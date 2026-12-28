// Git-Like In-Place Deliverable Versioning & Same-SHA-256 No-Op Guard.
// Reused by `sandbox-files-repo.ts` (`uploadFile` / `uploadFileStream`) and
// `cloud-text-repo.ts` (`writeCloudSpaceTextFile`) so agent deliverables evolve
// in place at clean versionless paths while preserving every prior revision in
// `sandbox_file_versions` (compatible with PR #91 version history, diff & rollback).
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ProjectEvent, SandboxArea, SandboxFile } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { mapSandboxFile, toIso } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import type { LifecycleBucket, SandboxFileWithTreeMeta } from './tree-crud-schemas.ts'
import { isPinnedReadmeFile, resolveEffectiveBucket } from './tree-taxonomy.ts'

export function isSha256Equal(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase()
}

export function isDeliverableInPlaceCandidate(input: {
  uploadedBy: 'customer' | 'agent'
  area: SandboxArea
  filename: string
  relativePath: string
}): boolean {
  return (
    input.uploadedBy === 'agent' &&
    input.area === 'deliverables' &&
    !isPinnedReadmeFile({ filename: input.filename, path: input.relativePath })
  )
}

export async function getActiveStorageUsedBytesTx(
  queryable: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  projectId: string,
): Promise<number> {
  const res = await queryable.query(
    `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
     FROM sandbox_files
     WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
    [projectId],
  )
  return Number(res.rows[0]?.total_bytes ?? 0)
}

export async function findActiveFileAtExactPathTx(
  client: PoolClient,
  projectId: string,
  area: SandboxArea,
  relativePath: string,
): Promise<Record<string, unknown> | null> {
  const res = await client.query(
    `SELECT * FROM sandbox_files
     WHERE project_id = $1 AND area = $2 AND path = $3
       AND purged_at IS NULL AND deleted_at IS NULL
     ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC
     LIMIT 1
     FOR UPDATE`,
    [projectId, area, relativePath],
  )
  return res.rows[0] ?? null
}

export async function findActivePinnedReadmeTx(
  client: PoolClient,
  projectId: string,
): Promise<Record<string, unknown> | null> {
  const res = await client.query(
    `SELECT * FROM sandbox_files
     WHERE project_id = $1 AND area = 'deliverables'
       AND LOWER(path) IN ('readme.md', 'deliverables/readme.md')
       AND purged_at IS NULL AND deleted_at IS NULL
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE`,
    [projectId],
  )
  return res.rows[0] ?? null
}

export interface DeliverableInPlaceUpgradeResult {
  file: SandboxFileWithTreeMeta
  unchanged: boolean
  created: false
  event: ProjectEvent | null
  cleanupNewBlob: boolean
  artifactTouched?: boolean
}

export async function applyDeliverableInPlaceVersionTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  input: {
    projectId: string
    existingRow: Record<string, unknown>
    filename: string
    mimeType: string
    version?: string
    lifecycleBucket?: LifecycleBucket | null
    stored: { bytes: number; sha256: string; storageRelPath: string }
    maxProjectStorageBytes?: number
    createQuotaError: (usedBytes: number, maxProjectStorageBytes: number) => HttpError
    emitFileUpdatedEvent?: boolean
    actor: ProjectEvent['actor']
    eventMeta?: {
      agentRole?: string
      agentLabel?: string
      summary?: string
      waveId?: string
    }
  },
): Promise<DeliverableInPlaceUpgradeResult> {
  const existing = input.existingRow
  const existingId = String(existing.id)
  const requestedVer = input.version?.trim() || undefined
  const currentVer = existing.version ? String(existing.version) : undefined

  // Case 1: Identical bytes (same sha256) & unchanged filename -> idempotent no-op!
  // Zero duplicate sandbox_file_versions rows, zero version_num bump, zero spurious file_updated events.
  if (
    isSha256Equal(input.stored.sha256, String(existing.sha256)) &&
    input.filename === String(existing.filename)
  ) {
    let finalRow = existing
    if (requestedVer && requestedVer !== currentVer) {
      const lblRes = await client.query(
        `UPDATE sandbox_files
         SET version = $3
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [existingId, input.projectId, requestedVer],
      )
      if (lblRes.rows[0]) {
        finalRow = lblRes.rows[0]
      }
    }
    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE file_id = $1`,
      [existingId],
    )
    const versionCount = 1 + Number(cntRes.rows[0]?.cnt ?? 0)
    const mapped = mapSandboxFile(finalRow) as SandboxFileWithTreeMeta
    return {
      file: {
        ...mapped,
        versionNum: Number(finalRow.version_num ?? 1),
        versionCount,
        updatedAt: toIso(finalRow.updated_at ?? finalRow.created_at),
      },
      unchanged: true,
      created: false,
      event: null,
      cleanupNewBlob: true,
    }
  }

  // Case 2: Real new revision -> enforce active storage quota delta BEFORE mutating.
  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  if (Number.isFinite(maxStorage) && maxStorage > 0) {
    const activeUsedBytes = await getActiveStorageUsedBytesTx(client, input.projectId)
    const curBytes = Number(existing.bytes ?? 0)
    const projectedBytes = Math.max(0, activeUsedBytes - curBytes) + input.stored.bytes
    if (projectedBytes > maxStorage) {
      throw input.createQuotaError(activeUsedBytes, maxStorage)
    }
  }

  const curVerNum = Number(existing.version_num ?? 1)
  const curVerLabel = currentVer ?? `v${curVerNum}`
  const nextVerNum = curVerNum + 1
  const nextVerLabel = requestedVer ?? `v${nextVerNum}`

  // Snapshot the prior active revision into sandbox_file_versions (preserving its storage_rel_path).
  await client.query(
    `INSERT INTO sandbox_file_versions (
       id, file_id, project_id, version_num, version_label,
       filename, path, mime_type, bytes, sha256, storage_rel_path,
       note, created_by, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (file_id, version_num) DO NOTHING`,
    [
      `sfv_${randomUUID().slice(0, 12)}`,
      existingId,
      input.projectId,
      curVerNum,
      curVerLabel,
      String(existing.filename),
      String(existing.path),
      String(existing.mime_type),
      Number(existing.bytes ?? 0),
      String(existing.sha256),
      String(existing.storage_rel_path),
      null,
      String(existing.uploaded_by ?? 'agent'),
      existing.updated_at ?? existing.created_at ?? new Date(),
    ],
  )

  const updRes = await client.query(
    `UPDATE sandbox_files
     SET filename = $3,
         mime_type = $4,
         bytes = $5,
         sha256 = $6,
         storage_rel_path = $7,
         version = $8,
         version_num = $9,
         lifecycle_bucket = COALESCE($10, lifecycle_bucket),
         updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
     WHERE id = $1 AND project_id = $2
     RETURNING *`,
    [
      existingId,
      input.projectId,
      input.filename,
      input.mimeType,
      input.stored.bytes,
      input.stored.sha256,
      input.stored.storageRelPath,
      nextVerLabel,
      nextVerNum,
      input.lifecycleBucket ?? null,
    ],
  )
  await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [input.projectId])
  const artifactTouched =
    (await ctx.touchArtifactsForFileVersionTx?.(client, input.projectId, existingId)) ?? false

  const updatedRow = updRes.rows[0]!
  const cntRes = await client.query(
    `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE file_id = $1`,
    [existingId],
  )
  const versionCount = 1 + Number(cntRes.rows[0]?.cnt ?? 1)
  const effBucket = resolveEffectiveBucket({
    area: String(updatedRow.area),
    path: String(updatedRow.path),
    filename: String(updatedRow.filename),
    mimeType: String(updatedRow.mime_type),
    lifecycleBucket: updatedRow.lifecycle_bucket ? String(updatedRow.lifecycle_bucket) : null,
  })

  let event: ProjectEvent | null = null
  if (input.emitFileUpdatedEvent !== false) {
    const appended = await ctx.appendEventTx(client, input.projectId, input.actor, {
      kind: 'file_updated',
      fileId: existingId,
      filename: String(updatedRow.filename),
      area: 'deliverables',
      previousVersion: curVerLabel,
      version: nextVerLabel,
      versionNum: nextVerNum,
      operation: 'replaced',
      ...(effBucket ? { lifecycleBucket: effBucket } : {}),
      ...(input.eventMeta?.agentRole ? { agentRole: input.eventMeta.agentRole } : {}),
      ...(input.eventMeta?.agentLabel ? { agentLabel: input.eventMeta.agentLabel } : {}),
      ...(input.eventMeta?.waveId ? { waveId: input.eventMeta.waveId } : {}),
      summary:
        input.eventMeta?.summary?.trim() ||
        `已更新交付物 ${String(updatedRow.filename)} 至 ${nextVerLabel}`,
      affectedFileIds: [existingId],
    } as unknown as ProjectEvent['payload'])
    event = appended.event
  }

  return {
    file: {
      ...(mapSandboxFile(updatedRow) as SandboxFileWithTreeMeta),
      lifecycleBucket: effBucket,
      versionNum: nextVerNum,
      versionCount,
      updatedAt: toIso(updatedRow.updated_at ?? updatedRow.created_at),
    },
    unchanged: false,
    created: false,
    event,
    cleanupNewBlob: false,
    artifactTouched,
  }
}

export type UploadedSandboxFileResult = SandboxFile & {
  unchanged?: boolean
  created?: boolean
}

export async function assertProjectStorageDeltaTx(
  client: PoolClient,
  projectId: string,
  incomingBytes: number,
  replacedBytes: number,
  maxProjectStorageBytes: number | undefined,
  createQuotaError: (usedBytes: number, maxStorage: number) => HttpError,
): Promise<void> {
  const maxStorage = Number(maxProjectStorageBytes ?? 0)
  if (!Number.isFinite(maxStorage) || maxStorage <= 0) return
  const usedBytes = await getActiveStorageUsedBytesTx(client, projectId)
  const projected = Math.max(0, usedBytes - Math.max(0, replacedBytes)) + Math.max(0, incomingBytes)
  if (projected > maxStorage) {
    throw createQuotaError(usedBytes, maxStorage)
  }
}

export async function commitUploadedProjectFileTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  input: {
    project: { id: string; subject: string }
    fileId: string
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    version?: string
    lifecycleBucket?: LifecycleBucket | null
    uploadedBy: 'customer' | 'agent'
    agentId?: string
    stored: { bytes: number; sha256: string; storageRelPath: string }
    canInPlaceDeliverable: boolean
    isAgentDeliverableReadme: boolean
    maxProjectStorageBytes?: number
    createQuotaError: (usedBytes: number, maxStorage: number) => HttpError
  },
): Promise<{
  file: SandboxFile
  unchanged: boolean
  created: boolean
  event: ProjectEvent | null
  cleanupNewBlob: boolean
  artifactTouched?: boolean
}> {
  const projLock = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
    input.project.id,
  ])
  if (!projLock.rows[0]) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${input.project.id}`)
  }
  if (projLock.rows[0].purged_at) {
    throw new HttpError(409, 'project_purged', `Project ${input.project.id} has been purged`)
  }
  const lockedProject = ctx.mapProjectRow(projLock.rows[0])
  if (lockedProject.status === 'cancelled' || lockedProject.status === 'completed') {
    throw new HttpError(
      409,
      'project_closed',
      `Project ${input.project.id} is ${lockedProject.status} and can no longer accept file uploads`,
    )
  }

  if (input.isAgentDeliverableReadme) {
    if (input.relativePath.toLowerCase() !== 'readme.md') {
      throw new HttpError(
        400,
        'cannot_replace_readme',
        '工程主简报 README.md 受保护，请使用简报编辑入口更新',
      )
    }
    const existingReadme = await findActivePinnedReadmeTx(client, input.project.id)
    if (existingReadme) {
      throw new HttpError(
        400,
        'cannot_replace_readme',
        '工程主简报 README.md 受保护，请使用简报编辑入口更新',
      )
    }
  }

  if (input.canInPlaceDeliverable) {
    const existingRow = await findActiveFileAtExactPathTx(
      client,
      input.project.id,
      input.area,
      input.relativePath,
    )
    if (existingRow) {
      return applyDeliverableInPlaceVersionTx(ctx, client, {
        projectId: input.project.id,
        existingRow,
        filename: input.filename,
        mimeType: input.mimeType,
        version: input.version,
        lifecycleBucket: input.lifecycleBucket,
        stored: input.stored,
        maxProjectStorageBytes: input.maxProjectStorageBytes,
        createQuotaError: input.createQuotaError,
        emitFileUpdatedEvent: true,
        actor: {
          role: 'agent',
          id: input.agentId ?? lockedProject.claimedBy ?? 'agent',
        },
      })
    }
  }

  await assertProjectStorageDeltaTx(
    client,
    input.project.id,
    input.stored.bytes,
    0,
    input.maxProjectStorageBytes,
    input.createQuotaError,
  )

  const { rows } = await client.query(
    `INSERT INTO sandbox_files (
       id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
       bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
     RETURNING *`,
    [
      input.fileId,
      input.project.id,
      input.project.subject,
      input.area,
      input.lifecycleBucket ?? null,
      input.relativePath,
      input.filename,
      input.mimeType,
      input.stored.bytes,
      input.stored.sha256,
      input.version ?? null,
      input.uploadedBy,
      input.stored.storageRelPath,
    ],
  )
  return {
    file: mapSandboxFile(rows[0]!),
    unchanged: false,
    created: true,
    event: null,
    cleanupNewBlob: false,
  }
}

export function isCloudTextReadableFile(filename: string, mimeType: string): boolean {
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (
    baseMime.startsWith('text/') ||
    baseMime === 'application/json' ||
    baseMime === 'application/ld+json' ||
    baseMime === 'application/xml' ||
    baseMime === 'application/yaml' ||
    baseMime === 'application/x-yaml' ||
    baseMime === 'application/javascript' ||
    baseMime === 'application/typescript'
  ) {
    return true
  }
  const dot = filename.lastIndexOf('.')
  const ext = dot >= 0 ? filename.slice(dot).toLowerCase() : ''
  return [
    '.md', '.markdown', '.txt', '.json', '.jsonl', '.csv', '.tsv',
    '.yaml', '.yml', '.xml', '.html', '.htm', '.css', '.js', '.mjs',
    '.ts', '.sql', '.toml', '.ini', '.log',
  ].includes(ext)
}

export async function lockOpenProjectForWriteTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  projectId: string,
) {
  const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [projectId])
  if (!projRes.rows[0]) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  const project = ctx.mapProjectRow(projRes.rows[0])
  if (projRes.rows[0].purged_at) {
    throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
  }
  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
  }
  return { project, row: projRes.rows[0] as Record<string, unknown> }
}

export function buildAgentFileEventActor(
  agentIdHeader: string | undefined,
  claimedBy: string | null | undefined,
  meta: { agentLabel?: string; agentRole?: string; waveId?: string },
): ProjectEvent['actor'] {
  return {
    role: 'agent',
    id: agentIdHeader ?? claimedBy ?? 'agent',
    ...(meta.agentLabel ? { name: meta.agentLabel } : {}),
    ...(meta.agentRole ? { agentRole: meta.agentRole } : {}),
    ...(meta.agentLabel ? { agentLabel: meta.agentLabel } : {}),
    ...(meta.waveId ? { waveId: meta.waveId } : {}),
  }
}

export function applyCloudTextPatchEdits(
  initialContent: string,
  filename: string,
  edits: ReadonlyArray<{ target: string; replacement: string; replaceAll?: boolean }>,
): { content: string; appliedEdits: number } {
  let content = initialContent
  let appliedEdits = 0
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!
    if (!content.includes(edit.target)) {
      throw new HttpError(
        400,
        'patch_target_not_found',
        `Patch edit #${i} target text was not found in "${filename}"`,
        { editIndex: i },
      )
    }
    if (edit.replaceAll) {
      content = content.split(edit.target).join(edit.replacement)
    } else {
      const idx = content.indexOf(edit.target)
      content = content.slice(0, idx) + edit.replacement + content.slice(idx + edit.target.length)
    }
    appliedEdits += 1
  }
  return { content, appliedEdits }
}

export function inferCloudTextMimeType(filename: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.trim()) return explicitMime.trim()
  const dot = filename.lastIndexOf('.')
  const ext = dot >= 0 ? filename.slice(dot).toLowerCase() : ''
  switch (ext) {
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
    case '.json':
    case '.jsonl':
      return 'application/json; charset=utf-8'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.yaml':
    case '.yml':
      return 'text/yaml; charset=utf-8'
    case '.xml':
      return 'application/xml; charset=utf-8'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    default:
      return 'text/plain; charset=utf-8'
  }
}

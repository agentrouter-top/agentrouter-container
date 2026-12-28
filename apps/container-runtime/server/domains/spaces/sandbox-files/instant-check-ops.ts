import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SafeRelativePathSchema, type SandboxFile } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'
import {
  createProjectStorageQuotaError,
  getProjectStorageUsedBytes,
  runUploadPreCheck,
} from './quota-and-precheck.ts'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export const InstantCheckFileItemSchema = z.object({
  clientKey: z.string().trim().min(1).max(200),
  filename: z.string().trim().min(1).max(260),
  relativePath: SafeRelativePathSchema.optional(),
  bytes: z.number().int().nonnegative(),
  sha256: z
    .string()
    .trim()
    .regex(SHA256_HEX_RE, 'sha256 must be a 64-character hex string')
    .transform((s) => s.toLowerCase())
    .optional(),
  mimeType: z.string().trim().min(1).max(200).optional(),
})

export const InstantCheckFilesRequestSchema = z.object({
  items: z.array(InstantCheckFileItemSchema).max(500),
})

export type InstantCheckFileResult =
  | { clientKey: string; status: 'already_exists'; file: SandboxFile }
  | { clientKey: string; status: 'instant_deduped'; file: SandboxFile }
  | { clientKey: string; status: 'quota_exceeded'; error: string }
  | { clientKey: string; status: 'upload_required' }

export interface InstantCheckProjectFilesInput {
  projectId: string
  expectedSubject?: string | ProjectAccessContext
  rawBody: unknown
  maxProjectStorageBytes?: number
  maxFileBytes?: number
}

function normalizeLookupPath(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
}

function findAlreadyExistsRow(
  rows: Array<Record<string, unknown>>,
  item: { filename: string; relativePath?: string; bytes: number; sha256?: string },
): Record<string, unknown> | null {
  const normFilename = normalizeLookupPath(item.filename)
  const normRelPath = item.relativePath ? normalizeLookupPath(item.relativePath) : null
  for (const row of rows) {
    if (Number(row.bytes) !== item.bytes) continue
    if (item.sha256 && String(row.sha256 || '').toLowerCase() !== item.sha256) continue
    const rowPath = normalizeLookupPath(String(row.path ?? ''))
    const rowFilename = normalizeLookupPath(String(row.filename ?? ''))
    if (normRelPath !== null) {
      if (rowPath === normRelPath) return row
      if (rowFilename === normFilename && (!rowPath.includes('/') || !normRelPath.includes('/'))) {
        return row
      }
    } else if (rowFilename === normFilename || rowPath === normFilename) {
      return row
    }
  }
  return null
}

export async function instantCheckProjectFiles(
  ctx: StoreDomainContext,
  input: InstantCheckProjectFilesInput,
): Promise<{ results: InstantCheckFileResult[] }> {
  const body = InstantCheckFilesRequestSchema.parse(input.rawBody)
  const normalizedItems = body.items.map((item) => ({
    ...item,
    effectiveRelativePath: SafeRelativePathSchema.parse(item.relativePath ?? item.filename),
  }))

  // Enforce identical access, purged, closed, uploadUnlocked, and manual_release / quota guards as POST /files.
  // Pass maxProjectStorageBytes: 0 here so already_exists skips never fail even when project is near quota;
  // instant_deduped enforces MAX_PROJECT_STORAGE_BYTES atomically per item below.
  const { project } = await runUploadPreCheck(ctx, {
    projectId: input.projectId,
    expectedSubject: input.expectedSubject,
    uploadedBy: 'customer',
    maxProjectStorageBytes: 0,
  })

  if (normalizedItems.length === 0) {
    return { results: [] }
  }

  // Strictly scoped to THIS SAME project_id + active non-purged inputs ONLY (zero cross-project/cross-tenant oracle,
  // and never exposes hidden manual_release working/ files).
  const activeRes = await ctx.pool.query(
    `SELECT *
     FROM sandbox_files
     WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND deleted_at IS NULL
     ORDER BY created_at ASC`,
    [project.id],
  )
  const activeRows: Array<Record<string, unknown>> = []
  const rowsByPath = new Map<string, Array<Record<string, unknown>>>()
  const rowsByFilename = new Map<string, Array<Record<string, unknown>>>()
  const rowsByHashBytes = new Map<string, Array<Record<string, unknown>>>()

  const indexActiveRow = (row: Record<string, unknown>) => {
    activeRows.push(row)
    const pKey = normalizeLookupPath(String(row.path ?? ''))
    const fKey = normalizeLookupPath(String(row.filename ?? ''))
    const sha = String(row.sha256 || '').toLowerCase()
    const bytes = Number(row.bytes)
    if (pKey) {
      const list = rowsByPath.get(pKey)
      if (list) list.push(row)
      else rowsByPath.set(pKey, [row])
    }
    if (fKey) {
      const list = rowsByFilename.get(fKey)
      if (list) list.push(row)
      else rowsByFilename.set(fKey, [row])
    }
    if (sha && Number.isFinite(bytes)) {
      const hbKey = `${sha}:${bytes}`
      const list = rowsByHashBytes.get(hbKey)
      if (list) list.push(row)
      else rowsByHashBytes.set(hbKey, [row])
    }
  }

  for (const row of activeRes.rows) {
    indexActiveRow(row)
  }

  const findExistingIndexed = (item: {
    filename: string
    relativePath?: string
    bytes: number
    sha256?: string
  }): Record<string, unknown> | null => {
    const normFilename = normalizeLookupPath(item.filename)
    const normRelPath = item.relativePath ? normalizeLookupPath(item.relativePath) : null
    if (normRelPath !== null) {
      const byPath = rowsByPath.get(normRelPath)
      if (byPath) {
        const hit = findAlreadyExistsRow(byPath, item)
        if (hit) return hit
      }
      const byFilename = rowsByFilename.get(normFilename)
      if (byFilename) {
        const hit = findAlreadyExistsRow(byFilename, item)
        if (hit) return hit
      }
      return null
    }
    const byFilename = rowsByFilename.get(normFilename)
    if (byFilename) {
      const hit = findAlreadyExistsRow(byFilename, item)
      if (hit) return hit
    }
    const byPath = rowsByPath.get(normFilename)
    if (byPath) {
      const hit = findAlreadyExistsRow(byPath, item)
      if (hit) return hit
    }
    return null
  }

  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0
  const maxFileBytes = Number(input.maxFileBytes ?? 0)
  const enforceMaxFileBytes = Number.isFinite(maxFileBytes) && maxFileBytes > 0
  let cachedUsedBytes: number | null = null

  const results: InstantCheckFileResult[] = []

  for (const item of normalizedItems) {
    // Case A: Exact resume skip (same normalized path/filename + exact bytes + matching sha256 if provided)
    const existingRow = findExistingIndexed(item)
    if (existingRow) {
      results.push({
        clientKey: item.clientKey,
        status: 'already_exists',
        file: mapSandboxFile(existingRow),
      })
      continue
    }

    // Case B: Same-project SHA-256 instant dedup (copies an independent blob on disk + atomic quota check)
    if (item.sha256 && (!enforceMaxFileBytes || item.bytes <= maxFileBytes)) {
      const hashCandidates = (rowsByHashBytes.get(`${item.sha256}:${item.bytes}`) ?? []).filter(
        (row) => Boolean(String(row.storage_rel_path || '').trim()),
      )

      if (hashCandidates.length > 0) {
        if (enforceStorageQuota) {
          if (cachedUsedBytes === null) {
            cachedUsedBytes = await getProjectStorageUsedBytes(ctx.pool, project.id)
          }
          if (cachedUsedBytes + item.bytes > maxStorage) {
            results.push({
              clientKey: item.clientKey,
              status: 'quota_exceeded',
              error: createProjectStorageQuotaError(cachedUsedBytes, maxStorage).message,
            })
            continue
          }
        }

        const fileId = `fil_${randomUUID().slice(0, 12)}`
        let copied: { storageRelPath: string; bytes: number; sha256: string } | null = null
        let matchedSourceRow: Record<string, unknown> | null = null

        for (const candidate of hashCandidates) {
          const candidateCopied = await ctx.storage.copyProjectFileBlob({
            sourceStorageRelPath: String(candidate.storage_rel_path || ''),
            expectedSourceSha256: item.sha256,
            expectedBytes: item.bytes,
            subject: project.subject,
            projectId: project.id,
            area: 'inputs',
            fileId,
            relativePath: item.effectiveRelativePath,
          })
          if (candidateCopied) {
            copied = candidateCopied
            matchedSourceRow = candidate
            break
          }
        }

        if (!copied || !matchedSourceRow) {
          results.push({ clientKey: item.clientKey, status: 'upload_required' })
          continue
        }

        const mimeType =
          item.mimeType || String(matchedSourceRow.mime_type || 'application/octet-stream')
        try {
          const txOutcome = await withTransaction(ctx.pool, async (client) => {
            await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])

            // Re-check concurrent race for already_exists inside the project lock
            const raceRes = await client.query(
              `SELECT *
               FROM sandbox_files
               WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND deleted_at IS NULL AND bytes = $2
                 AND (path = $3 OR filename = $4)`,
              [project.id, item.bytes, item.effectiveRelativePath, item.filename],
            )
            const concurrentExisting = findAlreadyExistsRow(raceRes.rows, item)
            if (concurrentExisting) {
              return { kind: 'already_exists' as const, row: concurrentExisting }
            }

            let currentUsed = 0
            if (enforceStorageQuota) {
              currentUsed = await getProjectStorageUsedBytes(client, project.id)
              if (currentUsed + copied!.bytes > maxStorage) {
                return { kind: 'quota_exceeded' as const, usedBytes: currentUsed }
              }
            }

            const { rows } = await client.query(
              `INSERT INTO sandbox_files (
                 id, project_id, subject, area, path, filename, mime_type,
                 bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
               ) VALUES ($1, $2, $3, 'inputs', $4, $5, $6, $7, $8, NULL, 'customer', $9, NOW(), NOW())
               RETURNING *`,
              [
                fileId,
                project.id,
                project.subject,
                item.effectiveRelativePath,
                item.filename,
                mimeType,
                copied!.bytes,
                copied!.sha256,
                copied!.storageRelPath,
              ],
            )
            await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
            return {
              kind: 'instant_deduped' as const,
              row: rows[0]!,
              usedBytesAfter: currentUsed + copied!.bytes,
            }
          })

          if (txOutcome.kind === 'already_exists') {
            await ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
            indexActiveRow(txOutcome.row)
            results.push({
              clientKey: item.clientKey,
              status: 'already_exists',
              file: mapSandboxFile(txOutcome.row),
            })
            continue
          }

          if (txOutcome.kind === 'quota_exceeded') {
            await ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
            cachedUsedBytes = txOutcome.usedBytes
            results.push({
              clientKey: item.clientKey,
              status: 'quota_exceeded',
              error: createProjectStorageQuotaError(txOutcome.usedBytes, maxStorage).message,
            })
            continue
          }

          if (enforceStorageQuota) {
            cachedUsedBytes = txOutcome.usedBytesAfter
          }
          indexActiveRow(txOutcome.row)
          results.push({
            clientKey: item.clientKey,
            status: 'instant_deduped',
            file: mapSandboxFile(txOutcome.row),
          })
          continue
        } catch (err) {
          await ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
          throw err
        }
      }
    }

    // Case C: Full streaming upload required
    results.push({ clientKey: item.clientKey, status: 'upload_required' })
  }

  return { results }
}

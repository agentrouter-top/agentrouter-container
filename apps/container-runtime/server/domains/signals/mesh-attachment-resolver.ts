// Verified Cross-Space Mesh Binary Attachment Resolver & Auto-Mounter.
// Strictly verifies that a requested `fileId` was delivered to `targetProjectId` via a
// same-tenant `trusted_project` AgentEvents mesh delivery (`mesh_deliveries` + `platform_signals`),
// resides in the sibling project's `deliverables/` area (never `inputs/` or `working/`),
// and idempotently mounts a read-only `project_external_refs` row (zero blob duplication).
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { tryParseEndpointUri } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import { ensureAgentMeshSchema } from './agent-mesh-schema.ts'

export interface ResolvedMeshAttachment {
  refId: string
  autoMounted: boolean
  deliveryId: string
  sourceProjectId: string
  meta: {
    id: string
    filename: string
    path: string
    mimeType: string
    bytes: number
    sha256: string
  }
  bytes: Uint8Array
}

function extractMatchingAttachment(
  payloadJson: unknown,
  fileId: string,
): { projectId: string | null } | null {
  if (!payloadJson || typeof payloadJson !== 'object' || Array.isArray(payloadJson)) return null
  const payload = payloadJson as Record<string, unknown>
  const mesh =
    payload.mesh && typeof payload.mesh === 'object' && !Array.isArray(payload.mesh)
      ? (payload.mesh as Record<string, unknown>)
      : null
  const list = Array.isArray(mesh?.attachments)
    ? mesh.attachments
    : Array.isArray(payload.attachments)
      ? payload.attachments
      : []

  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const att = entry as Record<string, unknown>
    if (att.kind !== 'sandbox_file') continue
    if (String(att.fileId ?? '') !== fileId) continue
    const projectId =
      typeof att.projectId === 'string' && att.projectId.trim() ? att.projectId.trim() : null
    return { projectId }
  }
  return null
}

export async function resolveVerifiedMeshAttachmentForProject(
  deps: { pool: Pool; storage: SandboxStorage },
  input: { targetProjectId: string; fileId: string; deliveryId?: string | null },
): Promise<ResolvedMeshAttachment> {
  const { pool, storage } = deps
  const { targetProjectId, fileId } = input
  const requestedDeliveryId = input.deliveryId?.trim() || null

  await ensureAgentMeshSchema(pool)

  const targetRes = await pool.query(
    `SELECT id, subject FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
    [targetProjectId],
  )
  const targetProj = targetRes.rows[0]
  if (!targetProj) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${targetProjectId}`)
  }
  const ownerSubject = String(targetProj.subject)

  const params: unknown[] = [targetProjectId, ownerSubject]
  let deliveryFilter = ''
  if (requestedDeliveryId) {
    params.push(requestedDeliveryId)
    deliveryFilter = `AND d.id = $${params.length}`
  }

  const deliveriesRes = await pool.query(
    `SELECT d.id AS delivery_id, d.from_uri, d.trust_level, s.payload_json
     FROM mesh_deliveries d
     INNER JOIN platform_signals s ON s.id = d.signal_id
     WHERE d.target_project_id = $1
       AND d.owner_subject = $2
       AND d.trust_level = 'trusted_project'
       ${deliveryFilter}
     ORDER BY d.signal_seq DESC
     LIMIT 100`,
    params,
  )

  let matchedDeliveryId: string | null = null
  let sourceProjectId: string | null = null

  for (const row of deliveriesRes.rows) {
    const att = extractMatchingAttachment(row.payload_json, fileId)
    if (!att) continue
    const fromParsed = tryParseEndpointUri(String(row.from_uri ?? ''))
    const fromProjectId = fromParsed?.kind === 'project_agent' ? fromParsed.projectId : null
    const candidateSourceId = att.projectId ?? fromProjectId
    if (!candidateSourceId || candidateSourceId === targetProjectId) continue
    // If both attachment.projectId and from_uri projectId exist, they must agree (prevents forged refs)
    if (att.projectId && fromProjectId && att.projectId !== fromProjectId) continue
    matchedDeliveryId = String(row.delivery_id)
    sourceProjectId = candidateSourceId
    break
  }

  if (!matchedDeliveryId || !sourceProjectId) {
    throw new HttpError(
      404,
      'mesh_attachment_not_found',
      `No verified same-tenant mesh attachment found for file ${fileId} in project ${targetProjectId}`,
    )
  }

  // Strictly enforce same-tenant source project & `deliverables/` area only!
  const srcProjRes = await pool.query(
    `SELECT id, subject FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
    [sourceProjectId],
  )
  const srcProj = srcProjRes.rows[0]
  if (!srcProj || String(srcProj.subject) !== ownerSubject) {
    throw new HttpError(
      403,
      'mesh_attachment_cross_tenant_denied',
      'Cross-tenant mesh attachment access is strictly forbidden',
    )
  }

  const fileRes = await pool.query(
    `SELECT id, filename, path, area, mime_type, bytes, sha256, storage_rel_path
     FROM sandbox_files
     WHERE id = $1
       AND project_id = $2
       AND subject = $3
       AND deleted_at IS NULL
       AND purged_at IS NULL
     LIMIT 1`,
    [fileId, sourceProjectId, ownerSubject],
  )
  const fileRow = fileRes.rows[0]
  if (!fileRow) {
    throw new HttpError(404, 'mesh_attachment_file_not_found', `Source file not found: ${fileId}`)
  }
  if (String(fileRow.area) !== 'deliverables') {
    throw new HttpError(
      403,
      'mesh_attachment_non_deliverable_denied',
      'Cross-space mesh attachment reads are restricted to sibling deliverables/ files',
    )
  }

  const filename = String(fileRow.filename)
  const sha256 = String(fileRow.sha256)
  const storageRelPath = String(fileRow.storage_rel_path)

  // Idempotently auto-mount a read-only `project_external_refs` pointer (zero blob duplication)
  const mountResult = await withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT id
       FROM project_external_refs
       WHERE project_id = $1
         AND owner_subject = $2
         AND source_kind = 'project'
         AND source_project_id = $3
         AND target_type = 'file'
         AND source_file_id = $4
       LIMIT 1`,
      [targetProjectId, ownerSubject, sourceProjectId, fileId],
    )
    if (existingRes.rows[0]) {
      return { refId: String(existingRes.rows[0].id), autoMounted: false }
    }
    const refId = `xref_${randomUUID().slice(0, 12)}`
    await client.query(
      `INSERT INTO project_external_refs (
         id, project_id, owner_subject, source_kind, source_project_id,
         source_file_id, source_folder_path, target_type, display_name, created_by, created_at
       ) VALUES ($1, $2, $3, 'project', $4, $5, NULL, 'file', $6, 'agent_mesh', NOW())`,
      [refId, targetProjectId, ownerSubject, sourceProjectId, fileId, filename.slice(0, 200)],
    )
    return { refId, autoMounted: true }
  })

  const bytes = await storage.readStoredFile(storageRelPath, sha256)

  return {
    refId: mountResult.refId,
    autoMounted: mountResult.autoMounted,
    deliveryId: matchedDeliveryId,
    sourceProjectId,
    meta: {
      id: String(fileRow.id),
      filename,
      path: String(fileRow.path),
      mimeType: String(fileRow.mime_type),
      bytes: bytes.byteLength,
      sha256,
    },
    bytes,
  }
}

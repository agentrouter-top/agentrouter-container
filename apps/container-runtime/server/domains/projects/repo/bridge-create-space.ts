import { randomUUID } from 'node:crypto'
import {
  BridgeCreateSpaceRequestSchema,
  normalizePathWithoutAreaPrefix,
  type BridgeCreateSpaceResponse,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../../../access-gate.ts'
import { HttpError } from '../../../errors.ts'
import type { ContainerStore } from '../../../store.ts'
import { writeProjectReadme } from '../../personal-space/index.ts'
import { findProjectEventByKey } from '../events-repo.ts'

async function resolveInputFiles(store: ContainerStore, source: Project, ids: string[]) {
  if (!ids.length) return []
  const { rows } = await store.pool.query<{
    origin: 'project' | 'personal'
    id: string
    path: string
    filename: string
    mime_type: string
    bytes: string
    sha256: string
    storage_rel_path: string
  }>(
    `SELECT id, path, filename, mime_type, bytes, sha256, storage_rel_path, 'project' AS origin
     FROM sandbox_files
     WHERE project_id = $1 AND id = ANY($3::text[]) AND purged_at IS NULL AND deleted_at IS NULL
     UNION ALL
     SELECT id, path, filename, mime_type, size_bytes, sha256, storage_rel_path, 'personal' AS origin
     FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $2 AND id = ANY($3::text[])`,
    [source.id, source.subject, ids],
  )
  const files = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => {
    const file = files.get(id)
    if (!file) {
      throw new HttpError(404, 'file_not_found', `File ${id} not found in project ${source.id} or personal space`)
    }
    return file
  })
}

export async function createSpaceFromBridge(
  store: ContainerStore,
  accessGate: AiAccessGateService,
  sourceProjectId: string,
  agentIdHeader: string | undefined,
  rawBody: unknown,
): Promise<BridgeCreateSpaceResponse> {
  const body = BridgeCreateSpaceRequestSchema.parse(rawBody)
  const source = await store.getProjectOrThrow(sourceProjectId)

  async function replay(event: ProjectEvent): Promise<BridgeCreateSpaceResponse> {
    const { payload } = event
    if (
      payload.kind !== 'ui_component' || payload.componentType !== 'space_entry' ||
      typeof payload.props.spaceId !== 'string' || typeof payload.props.fileCount !== 'number'
    ) {
      throw new HttpError(409, 'idempotency_key_conflict', 'Key already used for another event. Use a new key.')
    }
    const space = await store.getProjectOrThrow(payload.props.spaceId, source.subject)
    return { space, event, copiedFilesCount: payload.props.fileCount, deduplicated: true }
  }

  const existing = await findProjectEventByKey(store.pool, source.id, body.idempotencyKey)
  if (existing) return replay(existing)

  const files = await resolveInputFiles(store, source, body.copyFileIds ?? [])
  const { project: space } = await store.createProject(source.subject, {
    kind: 'space',
    title: body.title,
    workflowMode: body.workflowMode,
    collaborationMode: body.collaborationMode,
    intakeData: {
      createdFromProjectId: source.id,
      ...(body.description ? { description: body.description } : {}),
      ...(body.initialPrompt ? { initialPrompt: body.initialPrompt } : {}),
    },
  })

  let published = false
  try {
    const inputs = []
    for (const file of files) {
      const target = {
        subject: space.subject,
        projectId: space.id,
        area: 'inputs' as const,
        fileId: `fil_${randomUUID().slice(0, 12)}`,
        relativePath: file.origin === 'project' ? normalizePathWithoutAreaPrefix(file.path) : file.path,
      }
      const stored = file.origin === 'project'
        ? await store.storage.copyProjectFileBlob({
            ...target,
            sourceSubject: source.subject,
            sourceProjectId: source.id,
            sourceStorageRelPath: file.storage_rel_path,
            expectedSourceSha256: file.sha256,
            expectedBytes: Number(file.bytes),
          })
        : await store.storage.writeProjectFile({
            ...target,
            data: await store.storage.readStoredFile(file.storage_rel_path, file.sha256),
            expectedSha256: file.sha256,
            contentType: file.mime_type,
          })
      if (!stored) {
        throw new HttpError(500, 'blob_copy_failed', `Could not copy file ${file.id} from project ${source.id}`)
      }
      inputs.push({
        id: target.fileId,
        path: target.relativePath,
        filename: file.filename,
        mime_type: file.mime_type,
        bytes: stored.bytes,
        sha256: stored.sha256,
        storage_rel_path: stored.storageRelPath,
      })
    }
    if (inputs.length) {
      await store.pool.query(
        `INSERT INTO sandbox_files (
           id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
           bytes, sha256, uploaded_by, storage_rel_path
         )
         SELECT id, $1, $2, 'inputs', 'input', path, filename, mime_type, bytes, sha256, 'agent', storage_rel_path
         FROM jsonb_to_recordset($3::jsonb) AS files(
           id text, path text, filename text, mime_type text, bytes bigint, sha256 text, storage_rel_path text
         )`,
        [space.id, space.subject, JSON.stringify(inputs)],
      )
    }

    if (body.description || body.initialPrompt) {
      const markdown = [`# ${space.title}`, body.description, body.initialPrompt].filter(Boolean).join('\n\n')
      await writeProjectReadme(store, {
        projectId: space.id,
        expectedAccess: source.subject,
        rawBody: { markdown },
        createdBy: 'agent',
      })
    }

    const summary = body.description ?? body.initialPrompt
    const result = await store.postAgentEvent(source.id, agentIdHeader, {
      idempotencyKey: body.idempotencyKey,
      payload: {
        kind: 'ui_component',
        componentType: 'space_entry',
        interactive: false,
        requiresBell: false,
        title: space.title,
        summary: summary ?? '已创建新空间',
        props: { spaceId: space.id, title: space.title, summary: summary ?? '', fileCount: inputs.length },
      },
    })
    if (result.deduplicated) return replay(result.event)
    published = true
    accessGate.clearTurnInFlight(source.id)
    return { space, event: result.event, copiedFilesCount: inputs.length, deduplicated: false }
  } finally {
    // createProject commits independently. Discard an incomplete space or a concurrent duplicate.
    if (!published) {
      await store.pool.query(`DELETE FROM projects WHERE id = $1`, [space.id])
      await store.storage.deleteProjectFiles(space.subject, space.id)
    }
  }
}

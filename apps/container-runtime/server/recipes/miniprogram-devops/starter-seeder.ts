// Miniprogram DevOps starter workspace file preparation (with rollback cleanup) and transactional DB seeding.

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type {
  EventPayload,
  ProjectEvent,
  SandboxArea,
  SandboxFile,
} from '@agentrouter-top/container-protocol'
import type { SandboxStorage } from '../../storage.ts'
import {
  buildMiniprogramDevopsStarterFiles,
  MINIPROGRAM_DEVOPS_STARTER_DATASET,
} from './starter-files.ts'

export interface PreparedMiniprogramStarterFile {
  id: string
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  version: string
  bytes: number
  sha256: string
  storageRelPath: string
  isPrimaryArtifact: boolean
}

export interface PreparedMiniprogramStarterBundle {
  files: PreparedMiniprogramStarterFile[]
  primaryFileId: string
  primaryFilename: string
  openingMessage: string
  storageRelPaths: string[]
}

export async function prepareMiniprogramStarterFiles(
  storage: SandboxStorage,
  subject: string,
  projectId: string,
): Promise<PreparedMiniprogramStarterBundle> {
  const built = buildMiniprogramDevopsStarterFiles()
  const files: PreparedMiniprogramStarterFile[] = []
  const storageRelPaths: string[] = []

  try {
    for (const spec of built.files) {
      const fileId = `fil_${randomUUID().slice(0, 12)}`
      const stored = await storage.writeProjectFile({
        subject,
        projectId,
        area: spec.area,
        fileId,
        relativePath: spec.relativePath,
        data: Buffer.from(spec.content, 'utf8'),
      })
      storageRelPaths.push(stored.storageRelPath)
      files.push({
        id: fileId,
        area: spec.area,
        relativePath: spec.relativePath,
        filename: spec.filename,
        mimeType: spec.mimeType,
        version: 'v1',
        bytes: stored.bytes,
        sha256: stored.sha256,
        storageRelPath: stored.storageRelPath,
        isPrimaryArtifact: spec.isPrimaryArtifact,
      })
    }
  } catch (err) {
    for (const rel of storageRelPaths) {
      await storage.deleteStoredFile(rel).catch(() => {})
    }
    throw err
  }

  const primary = files.find((f) => f.isPrimaryArtifact) ?? files[files.length - 1]!
  return {
    files,
    primaryFileId: primary.id,
    primaryFilename: primary.filename,
    openingMessage: built.openingMessage,
    storageRelPaths,
  }
}

function mapInsertedSandboxFile(row: Record<string, unknown>): SandboxFile {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    subject: String(row.subject),
    area: row.area as SandboxArea,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    ...(row.version ? { version: String(row.version) } : {}),
    uploadedBy: row.uploaded_by as 'customer' | 'agent',
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }
}

export async function seedMiniprogramStarterProjectFiles(options: {
  client: PoolClient
  storage?: SandboxStorage
  projectId: string
  subject: string
  prepared?: PreparedMiniprogramStarterBundle
  appendEvent: (
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
  ) => Promise<{ event: ProjectEvent }>
}): Promise<{
  files: SandboxFile[]
  primaryFile: SandboxFile
  openingEvent: ProjectEvent
  storageRelPaths: string[]
}> {
  let bundle = options.prepared
  if (!bundle) {
    if (!options.storage) {
      throw new Error('seedMiniprogramStarterProjectFiles requires either prepared bundle or storage')
    }
    bundle = await prepareMiniprogramStarterFiles(options.storage, options.subject, options.projectId)
  }

  const insertedFiles: SandboxFile[] = []
  let primaryFile: SandboxFile | null = null

  for (const spec of bundle.files) {
    const fileRes = await options.client.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'agent', $11, NOW())
       RETURNING *`,
      [
        spec.id,
        options.projectId,
        options.subject,
        spec.area,
        spec.relativePath,
        spec.filename,
        spec.mimeType,
        spec.bytes,
        spec.sha256,
        spec.version,
        spec.storageRelPath,
      ],
    )
    const mapped = mapInsertedSandboxFile(fileRes.rows[0]!)
    insertedFiles.push(mapped)
    if (spec.isPrimaryArtifact) {
      primaryFile = mapped
    }
  }

  if (!primaryFile) {
    primaryFile = insertedFiles[insertedFiles.length - 1]!
  }

  const appended = await options.appendEvent(
    options.client,
    options.projectId,
    { role: 'agent', id: 'mp_architect', name: '研发运维总控' },
    {
      kind: 'text',
      body: bundle.openingMessage,
      format: 'markdown',
      attachments: [],
      lane: 'frontdesk',
      meta: {
        entry: 'miniprogram_devops_starter',
        recipeFamily: MINIPROGRAM_DEVOPS_STARTER_DATASET.recipeFamily,
        starterFileId: primaryFile.id,
        starterFilename: primaryFile.filename,
      },
    },
  )

  return {
    files: insertedFiles,
    primaryFile,
    openingEvent: appended.event,
    storageRelPaths: bundle.storageRelPaths,
  }
}

export function shouldSeedMiniprogramStarter(
  containerId: string,
  hasStarterTemplate: boolean,
  intakeData: Record<string, unknown>,
): boolean {
  return containerId === 'miniprogram-devops-v1' && !hasStarterTemplate && intakeData.skipStarter !== true
}

export function buildMiniprogramStarterIntake(
  intakeData: Record<string, unknown>,
  prepared: PreparedMiniprogramStarterBundle,
): Record<string, unknown> {
  return {
    recipeFamily: MINIPROGRAM_DEVOPS_STARTER_DATASET.recipeFamily,
    ...intakeData,
    starterFileId: prepared.primaryFileId,
    starterFilename: prepared.primaryFilename,
    starterFilePath: `deliverables/${prepared.primaryFilename}`,
  }
}

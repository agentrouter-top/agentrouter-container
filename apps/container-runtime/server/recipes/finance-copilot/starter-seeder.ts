// Finance Copilot starter project file preparation (with rollback cleanup) and DB seeding.

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type {
  EventPayload,
  ProjectEvent,
  SandboxArea,
  SandboxFile,
} from '@agentrouter-top/container-protocol'
import type { ReconciliationModel } from '../../../web/modules/sheet-reconcile.js'
import type { SandboxStorage } from '../../storage.ts'
import { buildFinanceStarterArtifacts } from './starter-artifacts.ts'
import { FINANCE_STARTER_DATASET } from './starter-dataset.ts'

export interface PreparedFinanceStarterFile {
  id: string
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  version: string
  bytes: number
  sha256: string
  storageRelPath: string
  isPrimaryWorkbook: boolean
}

export interface PreparedFinanceStarterBundle {
  files: PreparedFinanceStarterFile[]
  primaryFileId: string
  primaryFilename: string
  openingMessage: string
  model: ReconciliationModel
  storageRelPaths: string[]
}

export async function prepareFinanceStarterFiles(
  storage: SandboxStorage,
  subject: string,
  projectId: string,
): Promise<PreparedFinanceStarterBundle> {
  const built = await buildFinanceStarterArtifacts()
  const specs: Array<{
    area: SandboxArea
    filename: string
    mimeType: string
    data: Uint8Array
    isPrimaryWorkbook: boolean
  }> = [
    {
      area: 'inputs',
      filename: FINANCE_STARTER_DATASET.bankFilename,
      mimeType: 'text/csv; charset=utf-8',
      data: built.bankCsvBytes,
      isPrimaryWorkbook: false,
    },
    {
      area: 'inputs',
      filename: FINANCE_STARTER_DATASET.invoiceFilename,
      mimeType: 'text/csv; charset=utf-8',
      data: built.invoiceCsvBytes,
      isPrimaryWorkbook: false,
    },
    {
      area: 'deliverables',
      filename: FINANCE_STARTER_DATASET.workbookFilename,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: built.workbookBytes,
      isPrimaryWorkbook: true,
    },
  ]

  const files: PreparedFinanceStarterFile[] = []
  const storageRelPaths: string[] = []
  try {
    for (const spec of specs) {
      const fileId = `fil_${randomUUID().slice(0, 12)}`
      const stored = await storage.writeProjectFile({
        subject,
        projectId,
        area: spec.area,
        fileId,
        relativePath: spec.filename,
        data: spec.data,
      })
      storageRelPaths.push(stored.storageRelPath)
      files.push({
        id: fileId,
        area: spec.area,
        relativePath: spec.filename,
        filename: spec.filename,
        mimeType: spec.mimeType,
        version: 'v1',
        bytes: stored.bytes,
        sha256: stored.sha256,
        storageRelPath: stored.storageRelPath,
        isPrimaryWorkbook: spec.isPrimaryWorkbook,
      })
    }
  } catch (err) {
    for (const rel of storageRelPaths) {
      await storage.deleteStoredFile(rel).catch(() => {})
    }
    throw err
  }

  const primary = files.find((f) => f.isPrimaryWorkbook) ?? files[files.length - 1]!
  return {
    files,
    primaryFileId: primary.id,
    primaryFilename: primary.filename,
    openingMessage: built.openingMessage,
    model: built.model,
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

export async function seedFinanceStarterProjectFiles(options: {
  client: PoolClient
  storage?: SandboxStorage
  projectId: string
  subject: string
  prepared?: PreparedFinanceStarterBundle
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
      throw new Error('seedFinanceStarterProjectFiles requires either prepared bundle or storage')
    }
    bundle = await prepareFinanceStarterFiles(options.storage, options.subject, options.projectId)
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
    if (spec.isPrimaryWorkbook) {
      primaryFile = mapped
    }
  }

  if (!primaryFile) {
    primaryFile = insertedFiles[insertedFiles.length - 1]!
  }

  const appended = await options.appendEvent(
    options.client,
    options.projectId,
    { role: 'agent', id: 'reconciliation_lead', name: '对账主控' },
    {
      kind: 'text',
      body: bundle.openingMessage,
      format: 'markdown',
      attachments: [],
      lane: 'frontdesk',
      meta: {
        entry: 'finance_starter',
        periodMonth: FINANCE_STARTER_DATASET.periodMonth,
        entityName: FINANCE_STARTER_DATASET.entityName,
        starterFileId: primaryFile.id,
        starterFilename: primaryFile.filename,
        reconciledCount: bundle.model.kpis.reconciledCount,
        anomalyCount: bundle.model.kpis.anomalyCount,
        netVarianceFen: bundle.model.kpis.netVarianceFen,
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

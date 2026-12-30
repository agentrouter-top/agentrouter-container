// Starter-template, finance/miniprogram recipe seeding, and initial intake preparation helpers.

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type {
  CreateProjectInputSchema,
  ProjectEvent,
  SandboxFile,
  StarterTemplateSeed,
} from '@agentrouter-top/container-protocol'
import {
  FINANCE_STARTER_DATASET,
  prepareFinanceStarterFiles,
  seedFinanceStarterProjectFiles,
  type PreparedFinanceStarterBundle,
} from '../../../recipes/finance-copilot.ts'
import {
  buildMiniprogramStarterIntake,
  prepareMiniprogramStarterFiles,
  seedMiniprogramStarterProjectFiles,
  shouldSeedMiniprogramStarter,
  type PreparedMiniprogramStarterBundle,
} from '../../../recipes/miniprogram-devops.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import { sanitizeStarterTemplateSeed, type StoreDomainContext } from '../../shared/types.ts'
import { isDefaultChatPlaceholderTitle } from './chat-title.ts'

export type ParsedCreateProjectInput = ReturnType<typeof CreateProjectInputSchema.parse>

export interface PreparedProjectStarter {
  tpl: StarterTemplateSeed | null
  sanitizedTpl: ReturnType<typeof sanitizeStarterTemplateSeed> | null
  starterFileId: string | null
  storedStarter: { storageRelPath: string; bytes: number; sha256: string } | null
  preparedFinanceStarter: PreparedFinanceStarterBundle | null
  preparedMiniprogramStarter: PreparedMiniprogramStarterBundle | null
  rollbackPaths: string[]
}

export async function prepareProjectStarterArtifacts(
  ctx: StoreDomainContext,
  subject: string,
  projectId: string,
  body: ParsedCreateProjectInput,
): Promise<PreparedProjectStarter> {
  const isChatKind = body.kind === 'chat'
  const tpl = !isChatKind ? (body.starterTemplate ?? null) : null
  const sanitizedTpl = tpl ? sanitizeStarterTemplateSeed(tpl) : null
  const isFinanceStarter =
    !isChatKind &&
    ctx.container.id === 'finance-copilot-v1' &&
    body.intakeData?.entry === 'finance_starter' &&
    !tpl
  const isMiniprogramStarter =
    !isChatKind && shouldSeedMiniprogramStarter(ctx.container.id, Boolean(tpl), body.intakeData)
  const starterFileId = tpl ? `fil_${randomUUID().slice(0, 12)}` : null

  let storedStarter: { storageRelPath: string; bytes: number; sha256: string } | null = null
  let preparedFinanceStarter: PreparedFinanceStarterBundle | null = null
  let preparedMiniprogramStarter: PreparedMiniprogramStarterBundle | null = null

  if (tpl && sanitizedTpl && starterFileId) {
    storedStarter = await ctx.storage.writeProjectFile({
      subject,
      projectId,
      area: 'deliverables',
      fileId: starterFileId,
      relativePath: sanitizedTpl.relativePath,
      data: Buffer.from(tpl.contentMarkdown, 'utf8'),
    })
  } else if (isFinanceStarter) {
    preparedFinanceStarter = await prepareFinanceStarterFiles(ctx.storage, subject, projectId)
  } else if (isMiniprogramStarter) {
    preparedMiniprogramStarter = await prepareMiniprogramStarterFiles(ctx.storage, subject, projectId)
  }

  const rollbackPaths = [
    ...(storedStarter ? [storedStarter.storageRelPath] : []),
    ...(preparedFinanceStarter?.storageRelPaths ?? []),
    ...(preparedMiniprogramStarter?.storageRelPaths ?? []),
  ]

  return {
    tpl,
    sanitizedTpl,
    starterFileId,
    storedStarter,
    preparedFinanceStarter,
    preparedMiniprogramStarter,
    rollbackPaths,
  }
}

export function buildInitialProjectIntakeData(
  body: ParsedCreateProjectInput,
  rawObj: Record<string, unknown> | null,
  prepared: PreparedProjectStarter,
): Record<string, unknown> {
  const { tpl, sanitizedTpl, starterFileId, preparedFinanceStarter, preparedMiniprogramStarter } =
    prepared

  if (tpl && sanitizedTpl && starterFileId) {
    return {
      ...body.intakeData,
      templateId: tpl.templateId,
      templateTitle: tpl.templateTitle,
      starterTemplateFileId: starterFileId,
      starterTemplateFilename: sanitizedTpl.safeFilename,
      starterTemplatePath: `deliverables/${sanitizedTpl.relativePath}`,
      starterTemplateVersion: sanitizedTpl.safeVersion,
    }
  }
  if (preparedFinanceStarter) {
    return {
      period_month: FINANCE_STARTER_DATASET.periodMonth,
      entity_name: FINANCE_STARTER_DATASET.entityName,
      ...body.intakeData,
      starterFileId: preparedFinanceStarter.primaryFileId,
      starterFilename: preparedFinanceStarter.primaryFilename,
      starterFilePath: `deliverables/${preparedFinanceStarter.primaryFilename}`,
    }
  }
  if (preparedMiniprogramStarter) {
    return buildMiniprogramStarterIntake(body.intakeData, preparedMiniprogramStarter)
  }
  if (body.kind !== 'chat') {
    return body.intakeData
  }

  const rawTitleProvided = typeof rawObj?.title === 'string' ? rawObj.title.trim() : ''
  const autoTitlePending =
    !rawTitleProvided || isDefaultChatPlaceholderTitle(rawTitleProvided)
  const existingEntry =
    typeof body.intakeData.entry === 'string' &&
    body.intakeData.entry !== 'zero_file' &&
    body.intakeData.entry.trim()
      ? body.intakeData.entry
      : 'blank_project'

  return {
    ...body.intakeData,
    entry: existingEntry,
    ...(autoTitlePending ? { autoTitlePending: true } : {}),
  }
}

export async function seedProjectStarterArtifactsTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  subject: string,
  projectId: string,
  projectRow: Record<string, unknown>,
  prepared: PreparedProjectStarter,
): Promise<{
  projectRow: Record<string, unknown>
  starterFile: SandboxFile | null
  openingEvent: ProjectEvent | null
}> {
  const {
    tpl,
    sanitizedTpl,
    starterFileId,
    storedStarter,
    preparedFinanceStarter,
    preparedMiniprogramStarter,
  } = prepared

  if (tpl && sanitizedTpl && starterFileId && storedStarter) {
    const fileRes = await client.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at
       ) VALUES ($1, $2, $3, 'deliverables', $4, $5, 'text/markdown; charset=utf-8', $6, $7, $8, 'agent', $9, NOW())
       RETURNING *`,
      [
        starterFileId,
        projectId,
        subject,
        sanitizedTpl.relativePath,
        sanitizedTpl.safeFilename,
        storedStarter.bytes,
        storedStarter.sha256,
        sanitizedTpl.safeVersion,
        storedStarter.storageRelPath,
      ],
    )
    const starterFile = mapSandboxFile(fileRes.rows[0]!)
    const appended = await ctx.appendEventTx(
      client,
      projectId,
      { role: 'agent', id: 'template_guide', name: '专属顾问' },
      {
        kind: 'text',
        body: tpl.openingMessage,
        format: 'markdown',
        attachments: [],
        lane: 'frontdesk',
        meta: {
          templateId: tpl.templateId,
          starterFileId: starterFile.id,
          starterFilename: sanitizedTpl.safeFilename,
          versionLabel: sanitizedTpl.safeVersion,
        },
      },
    )
    return {
      projectRow: { ...projectRow, last_event_seq: appended.event.seq },
      starterFile,
      openingEvent: appended.event,
    }
  }

  if (preparedFinanceStarter) {
    const seeded = await seedFinanceStarterProjectFiles({
      client,
      projectId,
      subject,
      prepared: preparedFinanceStarter,
      appendEvent: (txClient, projId, actor, payload) =>
        ctx.appendEventTx(txClient, projId, actor, payload),
    })
    return {
      projectRow: { ...projectRow, last_event_seq: seeded.openingEvent.seq },
      starterFile: seeded.primaryFile,
      openingEvent: seeded.openingEvent,
    }
  }

  if (preparedMiniprogramStarter) {
    const seeded = await seedMiniprogramStarterProjectFiles({
      client,
      projectId,
      subject,
      prepared: preparedMiniprogramStarter,
      appendEvent: (txClient, projId, actor, payload) =>
        ctx.appendEventTx(txClient, projId, actor, payload),
    })
    return {
      projectRow: { ...projectRow, last_event_seq: seeded.openingEvent.seq },
      starterFile: seeded.primaryFile,
      openingEvent: seeded.openingEvent,
    }
  }

  return { projectRow, starterFile: null, openingEvent: null }
}

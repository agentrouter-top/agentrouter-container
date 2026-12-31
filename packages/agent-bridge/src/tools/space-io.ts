// Cloud Space direct text I/O & non-destructive organization tools:
// `container_space_read`, `container_space_write`, `container_space_patch`, `container_space_organize`.
import { z } from 'zod'
import {
  BridgeSpaceOrganizeOperationSchema,
  BridgeSpacePatchEditSchema,
  DeliverableVersionModeSchema,
  SafeRelativePathSchema,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { sanitizeEdgeText, type TurnEdgeBudget } from '../edge-filter.ts'
import type { BridgeToolDefinition, BridgeToolRuntime } from './shared.ts'

function rethrowIfReadOnlyProtectedFile(err: unknown): never {
  if (err instanceof BridgeHttpError && err.status === 403 && err.code === 'user_memory_read_only_for_agent') {
    throw new BridgeHttpError(
      403,
      'user_memory_read_only_for_agent',
      '个人长期偏好与规范（偏好与规范.md / USER_MEMORY）对 Agent/Worker 严格只读，禁止直接写入、覆盖或删除；请提出建议由用户本人确认后在偏好设置中保存。 ' +
        '(Read-only USER_MEMORY [403 user_memory_read_only_for_agent]: agents and workers cannot mutate 偏好与规范.md directly.)',
      err.details,
    )
  }
  if (err instanceof BridgeHttpError && err.status === 403 && err.code === 'readonly_external_ref') {
    throw new BridgeHttpError(
      403,
      'readonly_external_ref',
      '外部引用文件为只读挂载，禁止修改源文件；如需改动请先读取内容并复制到当前工程目录（via container_space_write）。 ' +
        '(Read-only external reference [403 readonly_external_ref]: cannot modify mounted source files in place; copy into the active project if edits are needed.)',
      err.details,
    )
  }
  throw err
}

function sanitizeSpaceSummary(summary: string | undefined, budget: TurnEdgeBudget): string | undefined {
  const cleanSummary =
    summary !== undefined
      ? sanitizeEdgeText(summary, { maxChars: 1000 }) || undefined
      : undefined
  if (summary && cleanSummary !== summary) {
    const saved =
      Buffer.byteLength(summary, 'utf8') -
      Buffer.byteLength(cleanSummary ?? '', 'utf8')
    budget.recordSaved(saved)
  }
  return cleanSummary
}

function handleSpaceWriteError(err: unknown) {
  if (
    err instanceof BridgeHttpError &&
    err.status === 402 &&
    err.code === 'frontdesk_reserve_bulk_write_guard'
  ) {
    return {
      written: false,
      status: 'frontdesk_reserve_bulk_write_guard',
      maxBytes: Number(err.details?.maxBytes ?? 16_384),
      doNotRetry: true,
      recommendedCustomerMessage:
        typeof err.details?.recommendedCustomerMessage === 'string'
          ? err.details.recommendedCustomerMessage
          : err.message,
    }
  }
  rethrowIfReadOnlyProtectedFile(err)
}

export function createSpaceIoTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, getProfileAndBudget, defineTool } = rt

  return [
    defineTool(
      'container_space_read',
      'Read a text, Markdown, JSON, or CSV file directly from Cloud Space by fileId with optional 1-indexed line range (startLine/endLine) — zero local directory sync needed.',
      z.object({
        projectId: z.string().min(1),
        fileId: z.string().min(1),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
      }),
      async (args) => {
        try {
          return await ctx.client.readSpaceFileText(args.projectId, args.fileId, {
            startLine: args.startLine,
            endLine: args.endLine,
          })
        } catch (err) {
          // Graceful fallback for legacy servers that don't expose GET /space/files/:fileId/text yet
          if (!(err instanceof BridgeHttpError && err.status === 404)) throw err
          let bytes: Uint8Array
          let sha256: string
          let contentType: string
          let scope: 'project' | 'shared_customer' | 'shared_studio' = 'project'
          try {
            const dl = await ctx.client.downloadFile(args.projectId, args.fileId)
            bytes = dl.bytes
            sha256 = dl.sha256
            contentType = dl.contentType
          } catch {
            const dl = await ctx.client.downloadSpaceFile(args.fileId)
            bytes = dl.bytes
            sha256 = dl.sha256
            contentType = dl.contentType
            scope = 'shared_customer'
          }
          const fullText = Buffer.from(bytes).toString('utf8')
          const allLines = fullText.length === 0 ? [] : fullText.split(/\r?\n/)
          const startLine = Math.max(1, args.startLine ?? 1)
          const endLine =
            allLines.length === 0
              ? 0
              : Math.min(allLines.length, args.endLine ?? startLine + 799, startLine + 799)
          const slice =
            allLines.length === 0 || startLine > allLines.length
              ? []
              : allLines.slice(startLine - 1, endLine)
          return {
            fileId: args.fileId,
            scope,
            area: null,
            path: args.fileId,
            filename: args.fileId,
            mimeType: contentType,
            bytes: bytes.byteLength,
            sha256,
            version: null,
            totalLines: allLines.length,
            startLine,
            endLine,
            truncated: endLine < allLines.length,
            content: slice.join('\n'),
          }
        }
      },
    ),

    defineTool(
      'container_space_write',
      'Create or overwrite a working or deliverable text/Markdown/JSON/CSV file directly in Cloud Space with optional optimistic SHA-256 concurrency safety (expectedSha256). For deliverables, pass versionMode: "draft" during iterative multi-chapter drafting (updates in place as vN-draft in process bucket without bumping versions or emitting noisy file_updated events) and versionMode: "release" (or omit) when finalizing a milestone/delivery to promote cleanly to an official version.',
      z.object({
        projectId: z.string().min(1),
        area: z.enum(['working', 'deliverables']).default('working'),
        path: SafeRelativePathSchema,
        filename: z.string().trim().min(1).max(260).optional(),
        content: z.string().max(5_000_000),
        mimeType: z.string().trim().min(1).max(160).optional(),
        version: z.string().trim().min(1).max(64).optional(),
        versionMode: DeliverableVersionModeSchema.optional(),
        expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
        summary: z.string().trim().max(1000).optional(),
        agentRole: z.string().trim().min(1).max(64).optional(),
        agentLabel: z.string().trim().min(1).max(120).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        emitFileUpdatedEvent: z.boolean().optional(),
      }),
      async (args) => {
        const { budget } = await getProfileAndBudget()
        const cleanSummary = sanitizeSpaceSummary(args.summary, budget)
        try {
          return await ctx.client.writeSpaceFileText(args.projectId, {
            area: args.area,
            path: args.path,
            filename: args.filename,
            content: args.content,
            mimeType: args.mimeType,
            version: args.version,
            ...(args.versionMode !== undefined ? { versionMode: args.versionMode } : {}),
            expectedSha256: args.expectedSha256,
            summary: cleanSummary,
            agentRole: args.agentRole ?? (process.env.AR_SPECIALIST_ROLE?.trim() || undefined),
            agentLabel: args.agentLabel,
            waveId: args.waveId ?? (process.env.AR_WAVE_ID?.trim() || undefined),
            ...(args.emitFileUpdatedEvent !== undefined
              ? { emitFileUpdatedEvent: args.emitFileUpdatedEvent }
              : {}),
          })
        } catch (err) {
          return handleSpaceWriteError(err)
        }
      },
    ),

    defineTool(
      'container_space_patch',
      'Apply targeted exact text replacements (edits: [{target, replacement}]) to a Cloud Space file by fileId with optimistic SHA-256 safety (expectedSha256). On deliverables, pass versionMode: "draft" for iterative in-place drafting without version spam, or versionMode: "release" to promote/finalize an official version; omit versionMode to keep legacy copy-on-write forking into working/.',
      z.object({
        projectId: z.string().min(1),
        fileId: z.string().min(1),
        edits: z.array(BridgeSpacePatchEditSchema).min(1).max(50),
        expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
        createWorkingCopy: z.boolean().default(true),
        targetPath: SafeRelativePathSchema.optional(),
        version: z.string().trim().min(1).max(64).optional(),
        versionMode: DeliverableVersionModeSchema.optional(),
        summary: z.string().trim().max(1000).optional(),
        agentRole: z.string().trim().min(1).max(64).optional(),
        agentLabel: z.string().trim().min(1).max(120).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        emitFileUpdatedEvent: z.boolean().optional(),
      }),
      async (args) => {
        const { budget } = await getProfileAndBudget()
        const cleanSummary = sanitizeSpaceSummary(args.summary, budget)
        try {
          return await ctx.client.patchSpaceFileText(args.projectId, args.fileId, {
            edits: args.edits,
            expectedSha256: args.expectedSha256,
            createWorkingCopy: args.createWorkingCopy,
            targetPath: args.targetPath,
            version: args.version,
            ...(args.versionMode !== undefined ? { versionMode: args.versionMode } : {}),
            summary: cleanSummary,
            agentRole: args.agentRole ?? (process.env.AR_SPECIALIST_ROLE?.trim() || undefined),
            agentLabel: args.agentLabel,
            waveId: args.waveId ?? (process.env.AR_WAVE_ID?.trim() || undefined),
            ...(args.emitFileUpdatedEvent !== undefined
              ? { emitFileUpdatedEvent: args.emitFileUpdatedEvent }
              : {}),
          })
        } catch (err) {
          return handleSpaceWriteError(err)
        }
      },
    ),

    defineTool(
      'container_space_organize',
      'Non-destructively organize messy or unsorted files within a project into clean structured folders (e.g. 01-规范指引/, 02-核心设计/, 99-重复与归档/) by batch-updating relative paths and optional filenames. Preserves physical blobs untouched and records originalRelativePath on first move so zero user data is ever lost or deleted.',
      z.object({
        projectId: z.string().min(1),
        operations: z.array(BridgeSpaceOrganizeOperationSchema).min(1).max(200),
        summary: z.string().trim().max(1000).optional(),
        agentRole: z.string().trim().min(1).max(64).optional(),
        agentLabel: z.string().trim().min(1).max(120).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        emitEvent: z.boolean().default(true),
      }),
      async (args) => {
        const { budget } = await getProfileAndBudget()
        const cleanSummary = sanitizeSpaceSummary(args.summary, budget)
        try {
          return await ctx.client.organizeProjectFiles(args.projectId, {
            operations: args.operations,
            summary: cleanSummary,
            agentRole: args.agentRole ?? (process.env.AR_SPECIALIST_ROLE?.trim() || undefined),
            agentLabel: args.agentLabel,
            waveId: args.waveId ?? (process.env.AR_WAVE_ID?.trim() || undefined),
            emitEvent: args.emitEvent,
          })
        } catch (err) {
          return handleSpaceWriteError(err)
        }
      },
    ),
  ]
}

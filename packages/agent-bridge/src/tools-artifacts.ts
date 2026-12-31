// First-Class Artifact Substrate MCP Tools (`container_artifact_upsert`, `container_artifact_list`,
// `container_artifact_archive`). Spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT = 31`).
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  ArtifactKindSchema,
  ArtifactPinModeSchema,
  DeliverableVersionModeSchema,
  SafeRelativePathSchema,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import {
  sanitizeDeliverableFilename,
  sanitizeDeliverableRelativePath,
} from './path-safety.ts'

export const ContainerArtifactUpsertInputSchema = z
  .object({
    projectId: z.string().min(1),
    artifactId: z.string().trim().min(1).max(64).optional(),
    fileId: z.string().trim().min(1).max(128).optional(),
    localPath: z.string().min(1).optional(),
    relativePath: z.string().trim().min(1).max(256).optional(),
    filename: z.string().trim().min(1).max(200).optional(),
    mimeType: z.string().trim().min(1).max(160).optional(),
    version: z.string().trim().min(1).max(64).optional(),
    versionMode: DeliverableVersionModeSchema.optional(),
    kind: ArtifactKindSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().max(500).optional(),
    pinMode: ArtifactPinModeSchema.optional(),
    pinnedVersionNum: z.number().int().positive().nullable().optional(),
    includeInPack: z.boolean().optional(),
    displayOrder: z.number().int().min(0).max(10_000).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Boolean(v.fileId || v.localPath || v.artifactId), {
    message: 'One of fileId, localPath, or artifactId is required',
  })
  .superRefine((v, ctx) => {
    if (v.pinMode === 'pinned_version' && !v.pinnedVersionNum) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pinnedVersionNum'],
        message: 'pinnedVersionNum is required when pinMode is "pinned_version"',
      })
    }
    if (v.metadata && Buffer.byteLength(JSON.stringify(v.metadata), 'utf8') > 8192) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['metadata'],
        message: 'metadata exceeds 8 KB limit',
      })
    }
  })
export type ContainerArtifactUpsertInput = z.input<typeof ContainerArtifactUpsertInputSchema>

export const ContainerArtifactListInputSchema = z.object({
  projectId: z.string().min(1),
  kind: ArtifactKindSchema.optional(),
  status: z.enum(['active', 'superseded', 'archived', 'all']).default('active'),
  includeStale: z.boolean().default(false),
})
export type ContainerArtifactListInput = z.input<typeof ContainerArtifactListInputSchema>

export const ContainerArtifactArchiveInputSchema = z.object({
  projectId: z.string().min(1),
  artifactId: z.string().trim().min(1).max(64),
  status: z.enum(['archived', 'superseded']).default('archived'),
  reason: z.string().trim().max(300).optional(),
})
export type ContainerArtifactArchiveInput = z.input<typeof ContainerArtifactArchiveInputSchema>

export interface ArtifactToolContext {
  client: AgentBridgeClient
}

export interface ArtifactToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function inferArtifactMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  switch (ext) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    case '.pdf':
      return 'application/pdf'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.zip':
      return 'application/zip'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

export function createArtifactTools(ctx: ArtifactToolContext): ArtifactToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): ArtifactToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: toToolJsonSchema(inputSchema),
    execute: async (rawArgs: unknown) => {
      const parsed = inputSchema.parse(rawArgs ?? {})
      return handler(parsed)
    },
  })

  return [
    defineTool(
      'container_artifact_upsert',
      'Register or update a first-class logical Artifact (design_draft, official, companion, or recipe custom slug) pointing to an existing Cloud Space fileId OR uploading a localPath in place at a clean versionless deliverables path (preserving stable artifact_id & file_id across v1->v2->v4).',
      ContainerArtifactUpsertInputSchema,
      async (args) => {
        let resolvedFileId = args.fileId
        let uploadedFile: Awaited<ReturnType<AgentBridgeClient['uploadFile']>>['file'] | undefined

        if (!resolvedFileId && args.localPath) {
          const resolvedLocal = path.resolve(args.localPath)
          const data = await readFile(resolvedLocal)
          const rawDefaultName = args.filename ?? path.basename(resolvedLocal)
          let remotePath: string
          let filename: string

          if (args.relativePath !== undefined) {
            const sanitized = sanitizeDeliverableRelativePath(args.relativePath, rawDefaultName)
            remotePath = SafeRelativePathSchema.parse(sanitized.remotePath)
            filename =
              args.filename !== undefined
                ? sanitizeDeliverableFilename(args.filename)
                : sanitized.filename
          } else {
            filename = sanitizeDeliverableFilename(rawDefaultName)
            remotePath = SafeRelativePathSchema.parse(filename)
          }

          const uploaded = await ctx.client.uploadFile(args.projectId, {
            area: 'deliverables',
            path: remotePath,
            filename,
            mimeType: args.mimeType ?? inferArtifactMimeType(filename),
            version: args.version,
            ...(args.versionMode !== undefined ? { versionMode: args.versionMode } : {}),
            data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          })
          resolvedFileId = uploaded.file.id
          uploadedFile = uploaded.file
        }

        const upserted = await ctx.client.upsertArtifact(args.projectId, {
          ...(args.artifactId ? { artifactId: args.artifactId } : {}),
          ...(resolvedFileId ? { fileId: resolvedFileId } : {}),
          ...(args.kind ? { kind: args.kind } : {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.summary !== undefined ? { summary: args.summary } : {}),
          ...(args.pinMode ? { pinMode: args.pinMode } : {}),
          ...(args.pinnedVersionNum !== undefined
            ? { pinnedVersionNum: args.pinnedVersionNum }
            : {}),
          ...(args.includeInPack !== undefined ? { includeInPack: args.includeInPack } : {}),
          ...(args.displayOrder !== undefined ? { displayOrder: args.displayOrder } : {}),
          ...(args.metadata ? { metadata: args.metadata } : {}),
        })

        return uploadedFile ? { ...upserted, file: uploadedFile } : upserted
      },
    ),

    defineTool(
      'container_artifact_list',
      'List all registered logical Artifacts for a project (with versionNum, includeInPack, activeShareCount, and fileState) so you avoid duplicates and update existing artifacts in place.',
      ContainerArtifactListInputSchema,
      async (args) => {
        return ctx.client.listArtifacts(args.projectId, {
          ...(args.kind ? { kind: args.kind } : {}),
          status: args.status,
          includeStale: args.includeStale,
        })
      },
    ),

    defineTool(
      'container_artifact_archive',
      'Archive or supersede a logical Artifact (removes it from the active Artifacts shelf and future live_head packs WITHOUT deleting the physical file from the project repository).',
      ContainerArtifactArchiveInputSchema,
      async (args) => {
        return ctx.client.archiveArtifact(args.projectId, args.artifactId, {
          status: args.status,
          ...(args.reason ? { reason: args.reason } : {}),
        })
      },
    ),
  ]
}

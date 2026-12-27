// Async Office Document Render & Visual Verify MCP Tools (PR #107):
// `container_office_render_verify` & `container_office_verify_status`.
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 34 -> 36`).
import { z } from 'zod'
import {
  OfficeVerifyJobStatusSchema,
  type CreateOfficeVerifyJobResponse,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'

export const ContainerOfficeRenderVerifyInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    fileId: z.string().trim().min(1).max(128).optional(),
    path: z.string().trim().min(1).max(1024).optional(),
    notifyOnComplete: z.boolean().default(true),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .refine((v) => Boolean(v.fileId || v.path), {
    message: 'Either fileId or path is required',
  })
export type ContainerOfficeRenderVerifyInput = z.input<typeof ContainerOfficeRenderVerifyInputSchema>

export const ContainerOfficeVerifyStatusInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  jobId: z.string().trim().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  status: OfficeVerifyJobStatusSchema.optional(),
})
export type ContainerOfficeVerifyStatusInput = z.input<typeof ContainerOfficeVerifyStatusInputSchema>

export interface OfficeVerifyToolContext {
  client: AgentBridgeClient
}

export interface OfficeVerifyToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

export interface ContainerOfficeRenderVerifyToolOutput extends CreateOfficeVerifyJobResponse {
  jobId: string
  status: CreateOfficeVerifyJobResponse['job']['status']
  async: boolean
  note: string
}

const ASYNC_VERIFICATION_NOTE =
  'Verification running asynchronously — finish or continue other work; you will receive the result automatically when idle or can query with `container_office_verify_status`.'
const CACHED_VERIFICATION_NOTE =
  'Verification result served from recent cache — inspect metrics immediately.'

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createOfficeVerifyTools(ctx: OfficeVerifyToolContext): OfficeVerifyToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): OfficeVerifyToolDefinition => ({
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
      'container_office_render_verify',
      'Submit a non-blocking async Office document (.docx/.pptx/.xlsx/.doc/.ppt/.xls/.odt/.ods/.odp) render & PDF structural layout verification job to the server Gotenberg pipeline (POST /api/bridge/v1/projects/:projectId/office-verify). Returns jobId immediately in <1s without blocking your foreground turn — NEVER run local LibreOffice/Python render scripts when this tool is available. When notifyOnComplete=true (default), you will receive an AgentEvents notification automatically when idle with objective layout metrics (pageCount, emptyPageCount, suspectedOverflowPages, warnings).',
      ContainerOfficeRenderVerifyInputSchema,
      async (args): Promise<ContainerOfficeRenderVerifyToolOutput> => {
        const res = await ctx.client.createOfficeVerifyJob(args.projectId, {
          ...(args.fileId ? { fileId: args.fileId } : {}),
          ...(args.path ? { path: args.path } : {}),
          notifyOnComplete: args.notifyOnComplete,
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        })
        const isAsync = res.job.status === 'queued' || res.job.status === 'running'
        return {
          ...res,
          jobId: res.job.id,
          status: res.job.status,
          async: isAsync,
          note: isAsync ? ASYNC_VERIFICATION_NOTE : CACHED_VERIFICATION_NOTE,
        }
      },
    ),

    defineTool(
      'container_office_verify_status',
      'Query the status and objective PDF layout inspection metrics (pageCount, pdfBytes, emptyPageCount, suspectedOverflowPages, previewPdfUrl, warnings) of an async Office render verification job by jobId, or list recent verification jobs for projectId when jobId is omitted.',
      ContainerOfficeVerifyStatusInputSchema,
      async (args) => {
        if (args.jobId) {
          return ctx.client.getOfficeVerifyJob(args.projectId, args.jobId)
        }
        return ctx.client.listOfficeVerifyJobs(args.projectId, {
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.status ? { status: args.status } : {}),
        })
      },
    ),
  ]
}

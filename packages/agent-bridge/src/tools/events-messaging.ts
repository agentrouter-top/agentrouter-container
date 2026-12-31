// Timeline event polling, customer replies, messages, UI components and cards.
import { z } from 'zod'
import {
  EmitUiComponentRequestSchema,
  FileReceiptSchema,
  InteractiveCardSchema,
  MilestoneStatusSchema,
  SourceCitationSchema,
  type EventAttachment,
  type PostAgentEventInput,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import { filterOutboundTurnEvent } from '../edge-filter.ts'
import { readProjectCursor, writeProjectCursor } from '../sandbox.ts'
import {
  inferMimeType,
  type BridgeToolDefinition,
  type BridgeToolRuntime,
} from './shared.ts'

const DownloadLinkInputSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
  filename: z.string().trim().min(1).max(260).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  scope: z.enum(['project', 'shared_customer', 'shared_studio']).optional(),
  exportFormat: z.enum(['docx']).optional(),
})

type DownloadLinkInput = z.infer<typeof DownloadLinkInputSchema>

interface ResolvedCustomerDownloadLink {
  fileId: string
  filename: string
  label: string
  url: string
  mimeType: string
  bytes: number
  scope: 'project' | 'shared_customer' | 'shared_studio'
}

function buildCustomerFileDownloadUrl(
  projectId: string,
  fileId: string,
  scope: 'project' | 'shared_customer' | 'shared_studio',
  exportFormat?: 'docx',
): string {
  if (scope === 'shared_customer' || scope === 'shared_studio') {
    return exportFormat === 'docx'
      ? `/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}/export?format=docx`
      : `/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}/content`
  }
  return exportFormat === 'docx'
    ? `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/export?format=docx`
    : `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download`
}

async function resolveCustomerDownloadLinks(
  client: AgentBridgeClient,
  projectId: string,
  inputs: readonly DownloadLinkInput[],
): Promise<{ links: ResolvedCustomerDownloadLink[]; attachments: EventAttachment[] }> {
  if (inputs.length === 0) {
    return { links: [], attachments: [] }
  }

  const metaById = new Map<
    string,
    { filename: string; mimeType: string; bytes: number; scope: 'project' | 'shared_customer' | 'shared_studio' }
  >()
  try {
    const spaces = await client.getProjectSpaces(projectId)
    for (const f of spaces.projectFiles) {
      metaById.set(f.id, { filename: f.filename, mimeType: f.mimeType, bytes: f.bytes, scope: 'project' })
    }
    for (const f of spaces.sharedCustomer) {
      metaById.set(f.id, { filename: f.filename, mimeType: f.mimeType, bytes: f.sizeBytes, scope: 'shared_customer' })
    }
    for (const f of spaces.sharedStudio) {
      metaById.set(f.id, { filename: f.filename, mimeType: f.mimeType, bytes: f.sizeBytes, scope: 'shared_studio' })
    }
  } catch {
    try {
      const sb = await client.getSandbox(projectId)
      for (const f of sb.files) {
        metaById.set(f.id, { filename: f.filename, mimeType: f.mimeType, bytes: f.bytes, scope: 'project' })
      }
    } catch {
      // Non-fatal: still construct clean direct download URLs from caller arguments
    }
  }

  const links: ResolvedCustomerDownloadLink[] = []
  const attachments: EventAttachment[] = []
  const seenAttachmentIds = new Set<string>()

  for (const item of inputs) {
    const meta = metaById.get(item.fileId)
    const scope = item.scope ?? meta?.scope ?? 'project'
    const filename = item.filename ?? meta?.filename ?? item.fileId
    const mimeType = meta?.mimeType ?? inferMimeType(filename)
    const bytes = meta?.bytes ?? 0
    const url = buildCustomerFileDownloadUrl(projectId, item.fileId, scope, item.exportFormat)
    const defaultLabel = item.exportFormat === 'docx' ? `下载 Word：${filename}` : `下载：${filename}`
    const label = item.label ?? defaultLabel

    links.push({
      fileId: item.fileId,
      filename,
      label,
      url,
      mimeType,
      bytes,
      scope,
    })

    if (scope === 'project' && !seenAttachmentIds.has(item.fileId)) {
      seenAttachmentIds.add(item.fileId)
      attachments.push({
        fileId: item.fileId,
        filename,
        mimeType,
        bytes,
        kind: 'file',
      })
    }
  }

  return { links, attachments }
}

export function createEventsMessagingTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, sandboxOpts, getProfileAndBudget, defineTool } = rt

  return [
    defineTool(
      'container_get_events',
      'Fetch ordered project timeline events after a cursor (`afterSeq`). Defaults to the locally persisted cursor so PC sleep or restarts never lose messages.',
      z.object({
        projectId: z.string().min(1),
        afterSeq: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(200).default(100),
        advanceCursor: z.boolean().default(true),
      }),
      async (args) => {
        const afterSeq =
          args.afterSeq ?? (await readProjectCursor(ctx.workDir, args.projectId, sandboxOpts))
        const res = await ctx.client.getEvents(args.projectId, {
          afterSeq,
          limit: args.limit,
        })
        if (args.advanceCursor && res.lastSeq > afterSeq) {
          await writeProjectCursor(ctx.workDir, args.projectId, res.lastSeq, sandboxOpts)
        }
        return res
      },
    ),

    defineTool(
      'container_wait_reply',
      'Wait for the next customer message, ui_interaction or card_response (including request_changes and revision creditHoldId) using SSE with automatic cursor catch-up. Specify cardId to wait for a particular card or UI component response.',
      z.object({
        projectId: z.string().min(1),
        afterSeq: z.number().int().nonnegative().optional(),
        cardId: z.string().min(1).optional(),
        timeoutMs: z.number().int().min(100).max(600_000).default(60_000),
        pollIntervalMs: z.number().int().min(50).max(10_000).default(500),
        useSse: z.boolean().default(true),
      }),
      async (args) => {
        const afterSeq =
          args.afterSeq ?? (await readProjectCursor(ctx.workDir, args.projectId, sandboxOpts))
        const res = await ctx.client.waitForEvent(args.projectId, {
          afterSeq,
          timeoutMs: args.timeoutMs,
          pollIntervalMs: args.pollIntervalMs,
          useSse: args.useSse,
          predicate: (evt) => {
            if (args.cardId) {
              return (
                (evt.payload.kind === 'card_response' && evt.payload.cardId === args.cardId) ||
                (evt.payload.kind === 'ui_interaction' && evt.payload.componentId === args.cardId)
              )
            }
            return (
              evt.actor.role === 'customer' &&
              (evt.payload.kind === 'text' || evt.payload.kind === 'card_response' || evt.payload.kind === 'ui_interaction')
            )
          },
        })
        if (res.lastSeq > afterSeq) {
          await writeProjectCursor(ctx.workDir, args.projectId, res.lastSeq, sandboxOpts)
        }
        return res
      },
    ),

    defineTool(
      'container_post_message',
      'Send a proactive text message or workflow milestone update into the customer project timeline. Pass optional replyToSeq/replyToExcerpt to quote-reply a specific timeline event, fileReceipts for server-verified read/write/archive file receipts, citations for line-level source citations (fileId + startLine..endLine + optional headerLine), or downloadLinks (fileId + optional label/exportFormat) for direct download links.',
      z.object({
        projectId: z.string().min(1),
        kind: z.enum(['text', 'milestone']).default('text'),
        body: z.string().min(1).optional(),
        format: z.enum(['plain', 'markdown']).default('markdown'),
        replyToSeq: z.number().int().positive().optional(),
        replyToExcerpt: z.string().trim().min(1).max(240).optional(),
        fileReceipts: z.array(FileReceiptSchema).max(12).optional(),
        citations: z.array(SourceCitationSchema).max(32).optional(),
        downloadLinks: z.array(DownloadLinkInputSchema).max(20).optional(),
        stageId: z.string().min(1).optional(),
        label: z.string().min(1).optional(),
        status: MilestoneStatusSchema.optional(),
        progress: z.number().int().min(0).max(100).optional(),
        summary: z.string().optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const rawLane = process.env.AR_WATCH_LANE?.trim()
        const lane = rawLane === 'frontdesk' || rawLane === 'worker' ? rawLane : undefined
        const { profile, budget } = await getProfileAndBudget()

        if (args.kind === 'milestone') {
          if (!args.stageId || !args.label || !args.status) {
            throw new Error(
              'Milestone messages require stageId, label, and status.',
            )
          }
          const eventInput: PostAgentEventInput = {
            idempotencyKey: args.idempotencyKey,
            payload: {
              kind: 'milestone',
              stageId: args.stageId,
              label: args.label,
              status: args.status,
              progress: args.progress,
              summary: args.summary,
              ...(lane ? { lane } : {}),
            },
          }
          const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
          if (!filtered) {
            return {
              filtered: true,
              reason: 'edge_filter',
              tier: profile.tier,
              kind: 'milestone',
              bytesSaved: budget.bytesSaved,
            }
          }
          return ctx.client.postEvent(args.projectId, filtered)
        }

        if (!args.body) {
          throw new Error('Text messages require a non-empty body.')
        }

        const resolvedDownloads =
          args.downloadLinks && args.downloadLinks.length > 0
            ? await resolveCustomerDownloadLinks(ctx.client, args.projectId, args.downloadLinks)
            : { links: [], attachments: [] }

        let finalBody = args.body
        let finalFormat = args.format
        if (resolvedDownloads.links.length > 0) {
          const missingLines = resolvedDownloads.links
            .filter((l) => !finalBody.includes(l.url))
            .map((l) => `- [${l.label}](${l.url})`)
          if (missingLines.length > 0) {
            finalBody = `${finalBody.trimEnd()}\n\n${missingLines.join('\n')}`
          }
          finalFormat = 'markdown'
        }

        const eventInput: PostAgentEventInput = {
          idempotencyKey: args.idempotencyKey,
          payload: {
            kind: 'text',
            body: finalBody,
            format: finalFormat,
            attachments: resolvedDownloads.attachments,
            ...(lane ? { lane } : {}),
            ...(args.replyToSeq !== undefined ? { replyToSeq: args.replyToSeq } : {}),
            ...(args.replyToExcerpt ? { replyToExcerpt: args.replyToExcerpt } : {}),
            ...(args.fileReceipts && args.fileReceipts.length > 0
              ? { fileReceipts: args.fileReceipts }
              : {}),
            ...(args.citations && args.citations.length > 0
              ? { citations: args.citations }
              : {}),
            ...(resolvedDownloads.links.length > 0
              ? { meta: { downloadLinks: resolvedDownloads.links } }
              : {}),
          },
        }
        const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
        const posted = await ctx.client.postEvent(args.projectId, filtered ?? eventInput)
        return resolvedDownloads.links.length > 0
          ? { ...posted, downloadLinks: resolvedDownloads.links }
          : posted
      },
    ),

    defineTool(
      'container_emit_ui',
      'Post a UI component to the project timeline. Supply componentType and props. Reports, artifacts and space entries default to display only. Set requiresBell to false for interactions that need no reminder.',
      EmitUiComponentRequestSchema.extend({ projectId: z.string().min(1) }),
      async ({ projectId, ...component }) => ctx.client.emitUiComponent(projectId, component),
    ),

    defineTool(
      'container_post_card',
      'Post one of the 5 structured interactive cards (analysis_report, clarification_form, approval_gate, deliverable_bundle, vault_proposal) directly into the customer timeline, with optional crisp direct download links for referenced files.',
      z.object({
        projectId: z.string().min(1),
        cardId: z.string().min(1).optional(),
        card: InteractiveCardSchema,
        downloadLinks: z.array(DownloadLinkInputSchema).max(20).optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const { profile, budget } = await getProfileAndBudget()
        let resolvedLinks: ResolvedCustomerDownloadLink[] = []
        let cardPayload = args.card

        if (args.downloadLinks && args.downloadLinks.length > 0) {
          const resolved = await resolveCustomerDownloadLinks(
            ctx.client,
            args.projectId,
            args.downloadLinks,
          )
          resolvedLinks = resolved.links
          if (cardPayload.type === 'analysis_report' && resolvedLinks.length > 0) {
            const hasDownloadSec = cardPayload.sections.some((s) => s.id === 'download_links')
            if (!hasDownloadSec) {
              cardPayload = {
                ...cardPayload,
                sections: [
                  ...cardPayload.sections,
                  {
                    id: 'download_links',
                    heading: '文件下载链接',
                    bullets: resolvedLinks.map((l) => `[${l.label}](${l.url})`),
                    items: resolvedLinks.map((l) => ({
                      key: l.filename,
                      value: l.url,
                      status: 'ok' as const,
                      note: l.label,
                    })),
                  },
                ],
              }
            }
          }
        } else if (cardPayload.type === 'deliverable_bundle' && cardPayload.files.length > 0) {
          resolvedLinks = cardPayload.files.map((f) => ({
            fileId: f.fileId,
            filename: f.filename,
            label: `下载：${f.filename}`,
            url: buildCustomerFileDownloadUrl(args.projectId, f.fileId, 'project'),
            mimeType: f.mimeType,
            bytes: f.bytes,
            scope: 'project',
          }))
        }

        const eventInput: PostAgentEventInput = {
          idempotencyKey: args.idempotencyKey,
          payload: {
            kind: 'card',
            cardId: args.cardId,
            card: cardPayload,
          },
        }
        const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
        const posted = await ctx.client.postEvent(args.projectId, filtered ?? eventInput)
        return resolvedLinks.length > 0 ? { ...posted, downloadLinks: resolvedLinks } : posted
      },
    ),
  ]
}

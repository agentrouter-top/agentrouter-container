// The 22 MCP tools exposed by `@agentrouter-top/agent-bridge` for any local AI Agent
// (Antigravity, Claude Code, Codex, Cursor, OpenClaw).
// Strictly generic Product 1 primitives — Cloud-First direct space access + works with ANY Business Container consumer app.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import {
  ANNOTATION_STATUSES,
  AgentChallengeEventBodySchema,
  AgentHandoffEventBodySchema,
  ArtifactAnchorSchema,
  BridgeSpacePatchEditSchema,
  CanvasActivityEventBodySchema,
  CardContributorSchema,
  DeliverableMatrixSchema,
  FileUpdatedEventBodySchema,
  InteractiveCardSchema,
  MilestoneStatusSchema,
  PostAgentEventActorInputSchema,
  ProjectStatusSchema,
  SafeRelativePathSchema,
  TRIAGE_DECISIONS,
  TeamActivityEventBodySchema,
  VaultProposalItemSchema,
  estimateContainerPricing,
  resolveCliStreamProfile,
  validateContainerManifest,
  type CliStreamProfile,
  type PostAgentEventInput,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'
import {
  TurnEdgeBudget,
  filterOutboundTurnEvent,
  resolveCliStreamProfileFromEnv,
  sanitizeEdgeText,
  sanitizePublishDeliverablesInput,
} from './edge-filter.ts'
import type { HeartbeatManager } from './heartbeat.ts'
import { resolveSafeSandboxPath, sanitizeSegment } from './path-safety.ts'
import {
  getProjectSandboxDir,
  readProjectCursor,
  syncProjectSandbox,
  writeProjectCursor,
} from './sandbox.ts'

export interface BridgeToolContext {
  client: AgentBridgeClient
  heartbeats: HeartbeatManager
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface BridgeToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // Zod v4 native JSON Schema generator — zero external dependencies.
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
  return json
}

function inferMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  switch (ext) {
    case '.pdf':
      return 'application/pdf'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.md':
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
    default:
      return 'application/octet-stream'
  }
}

export const BRIDGE_MCP_TOOL_COUNT = 22

export function createBridgeTools(ctx: BridgeToolContext): BridgeToolDefinition[] {
  const rawStrict = process.env.AR_WATCH_STRICT_ISOLATION?.trim().toLowerCase()
  const envStrict =
    rawStrict === '1' || rawStrict === 'true' || rawStrict === 'yes' || rawStrict === 'on'
  const sandboxOpts = {
    isolationProfileId: ctx.isolationProfileId ?? (process.env.AR_WATCH_ISOLATION_PROFILE || null),
    strictIsolation: ctx.strictIsolation ?? envStrict,
  }

  let cachedProfile: CliStreamProfile | null = process.env.AR_CLI_STREAM_PROFILE_JSON?.trim()
    ? resolveCliStreamProfileFromEnv(process.env)
    : null
  let profileFetchPromise: Promise<CliStreamProfile> | null = null
  let turnBudget: TurnEdgeBudget | null = cachedProfile
    ? new TurnEdgeBudget(cachedProfile.maxPayloadBytesPerTurn)
    : null

  const getProfileAndBudget = async (): Promise<{
    profile: CliStreamProfile
    budget: TurnEdgeBudget
  }> => {
    if (!cachedProfile) {
      if (!profileFetchPromise) {
        profileFetchPromise = (async () => {
          try {
            if (typeof ctx.client.getAgentProfile === 'function') {
              const remote = await ctx.client.getAgentProfile()
              const resolved = resolveCliStreamProfile(remote?.cliStreamProfile ?? null)
              cachedProfile = resolved
              if (!turnBudget) {
                turnBudget = new TurnEdgeBudget(resolved.maxPayloadBytesPerTurn)
              }
              return resolved
            }
          } catch {
            // ignore profile fetch error and fall back to default L1
          }
          const fallback = resolveCliStreamProfile(null)
          cachedProfile = fallback
          if (!turnBudget) {
            turnBudget = new TurnEdgeBudget(fallback.maxPayloadBytesPerTurn)
          }
          return fallback
        })()
      }
      await profileFetchPromise
    }
    const profile = cachedProfile!
    if (!turnBudget) {
      turnBudget = new TurnEdgeBudget(profile.maxPayloadBytesPerTurn)
    }
    return { profile, budget: turnBudget }
  }
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): BridgeToolDefinition => ({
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
      'container_catalog',
      'Inspect the connected Business Container platform capability catalog (5 modular primitives & credit pricing), active container manifest, dependency validation, and estimated credit cost.',
      z.object({}),
      async () => {
        const res = await ctx.client.getCatalog()
        return {
          protocolVersion: res.protocolVersion,
          catalog: res.catalog,
          container: res.container,
          validation: validateContainerManifest(res.container, res.catalog),
          pricingEstimate: estimateContainerPricing(res.container, res.catalog),
        }
      },
    ),

    defineTool(
      'container_list_projects',
      'List open or active projects in the connected Business Container, optionally filtered by status.',
      z.object({
        status: z.array(ProjectStatusSchema).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      async (args) => {
        return ctx.client.listProjects({ status: args.status, limit: args.limit })
      },
    ),

    defineTool(
      'container_claim_project',
      'Claim a project for this Agent and automatically start a background lease heartbeat.',
      z.object({
        projectId: z.string().min(1),
        leaseTtlSeconds: z.number().int().min(30).max(3600).default(300),
      }),
      async (args) => {
        const claimed = await ctx.client.claimProject(args.projectId, args.leaseTtlSeconds)
        const lease = ctx.heartbeats.start(
          args.projectId,
          claimed.leaseTtlSeconds,
          claimed.leaseExpiresAt,
        )
        return {
          project: claimed.project,
          lease,
        }
      },
    ),

    defineTool(
      'container_release_project',
      'Release the active lease on a claimed project and stop its local background heartbeat so another Platform or Local AI Agent can take over.',
      z.object({
        projectId: z.string().min(1),
        reason: z.string().max(500).optional(),
      }),
      async (args) => {
        const released = await ctx.client.releaseProject(args.projectId, args.reason)
        ctx.heartbeats.stop(args.projectId)
        return released
      },
    ),

    defineTool(
      'container_sync_sandbox',
      'Download project space files (inputs/, working/, deliverables/), mounted Customer Vault profile & items, and Dual-Layer Shared Space files (shared/studio/ + shared/customer/) into an isolated local folder (<workDir>/prj_<id>/) with safe filename sanitization, SHA-256 skip, and deleted shared-file pruning.',
      z.object({
        projectId: z.string().min(1),
      }),
      async (args) => {
        return syncProjectSandbox(ctx.client, args.projectId, ctx.workDir, sandboxOpts)
      },
    ),

    defineTool(
      'container_get_spaces',
      'Inspect unified Dual-Layer Spaces for a project: studio shared reference files (shared_studio), customer cross-project shared files (shared_customer), and current project files (project).',
      z.object({
        projectId: z.string().min(1),
      }),
      async (args) => {
        return ctx.client.getProjectSpaces(args.projectId)
      },
    ),

    defineTool(
      'container_space_list',
      'Cloud-First Space listing: list project files (inputs/, working/, deliverables/) and mounted shared files (shared_customer, shared_studio) directly from cloud storage with IDs, folders, versions, sizes, MIME types, and SHA-256 checksums — zero local disk sync required.',
      z.object({
        projectId: z.string().min(1),
        scope: z.enum(['all', 'project', 'shared_customer', 'shared_studio']).default('all'),
        area: z.enum(['inputs', 'working', 'deliverables']).optional(),
        folder: z.string().max(256).optional(),
      }),
      async (args) => {
        let projectFiles: Array<{
          fileId: string
          scope: 'project'
          area: string
          folder: string
          path: string
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          version: string | null
          uploadedBy: string
          updatedAt: string
        }> = []
        let sharedCustomer: Array<{
          fileId: string
          scope: 'shared_customer'
          folder: string
          path: string
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          description: string | null
          updatedAt: string
        }> = []
        let sharedStudio: Array<{
          fileId: string
          scope: 'shared_studio'
          folder: string
          path: string
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          description: string | null
          updatedAt: string
        }> = []

        const folderOf = (p: string): string => {
          const clean = p.replace(/\\/g, '/')
          const idx = clean.lastIndexOf('/')
          return idx > 0 ? clean.slice(0, idx) : ''
        }

        try {
          const spaces = await ctx.client.getProjectSpaces(args.projectId)
          projectFiles = spaces.projectFiles.map((f) => ({
            fileId: f.id,
            scope: 'project' as const,
            area: f.area,
            folder: folderOf(f.path),
            path: f.path,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.bytes,
            sha256: f.sha256,
            version: f.version ?? null,
            uploadedBy: f.uploadedBy,
            updatedAt: f.createdAt,
          }))
          sharedCustomer = spaces.sharedCustomer.map((f) => ({
            fileId: f.id,
            scope: 'shared_customer' as const,
            folder: folderOf(f.path),
            path: f.path,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.sizeBytes,
            sha256: f.sha256,
            description: f.description ?? null,
            updatedAt: f.updatedAt,
          }))
          sharedStudio = spaces.sharedStudio.map((f) => ({
            fileId: f.id,
            scope: 'shared_studio' as const,
            folder: folderOf(f.path),
            path: f.path,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.sizeBytes,
            sha256: f.sha256,
            description: f.description ?? null,
            updatedAt: f.updatedAt,
          }))
        } catch (err) {
          if (!(err instanceof BridgeHttpError && err.status === 404)) throw err
          const sb = await ctx.client.getSandbox(args.projectId)
          projectFiles = sb.files.map((f) => ({
            fileId: f.id,
            scope: 'project' as const,
            area: f.area,
            folder: folderOf(f.path),
            path: f.path,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.bytes,
            sha256: f.sha256,
            version: f.version ?? null,
            uploadedBy: f.uploadedBy,
            updatedAt: f.createdAt,
          }))
        }

        const folderFilter = args.folder?.trim().replace(/^\/+|\/+$/g, '').toLowerCase() || null
        const matchesFolder = (p: string) =>
          !folderFilter || p.replace(/\\/g, '/').toLowerCase().startsWith(folderFilter)

        const filteredProject =
          args.scope === 'all' || args.scope === 'project'
            ? projectFiles.filter(
                (f) => (!args.area || f.area === args.area) && matchesFolder(f.path),
              )
            : []
        const filteredSharedCustomer =
          args.scope === 'all' || args.scope === 'shared_customer'
            ? sharedCustomer.filter((f) => matchesFolder(f.path))
            : []
        const filteredSharedStudio =
          args.scope === 'all' || args.scope === 'shared_studio'
            ? sharedStudio.filter((f) => matchesFolder(f.path))
            : []

        return {
          projectId: args.projectId,
          projectFiles: filteredProject,
          sharedCustomer: filteredSharedCustomer,
          sharedStudio: filteredSharedStudio,
          totalCount:
            filteredProject.length + filteredSharedCustomer.length + filteredSharedStudio.length,
        }
      },
    ),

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
      'Create or overwrite a working or deliverable text/Markdown/JSON/CSV file directly in Cloud Space with optional optimistic SHA-256 concurrency safety (expectedSha256), automatically emitting a live file_updated SSE event to the customer workspace.',
      z.object({
        projectId: z.string().min(1),
        area: z.enum(['working', 'deliverables']).default('working'),
        path: SafeRelativePathSchema,
        filename: z.string().trim().min(1).max(260).optional(),
        content: z.string().max(5_000_000),
        mimeType: z.string().trim().min(1).max(160).optional(),
        version: z.string().trim().min(1).max(64).optional(),
        expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
        summary: z.string().trim().max(1000).optional(),
        agentRole: z.string().trim().min(1).max(64).optional(),
        agentLabel: z.string().trim().min(1).max(120).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        emitFileUpdatedEvent: z.boolean().default(true),
      }),
      async (args) => {
        const { budget } = await getProfileAndBudget()
        const cleanSummary =
          args.summary !== undefined
            ? sanitizeEdgeText(args.summary, { maxChars: 1000 }) || undefined
            : undefined
        if (args.summary && cleanSummary !== args.summary) {
          const saved =
            Buffer.byteLength(args.summary, 'utf8') -
            Buffer.byteLength(cleanSummary ?? '', 'utf8')
          budget.recordSaved(saved)
        }
        return ctx.client.writeSpaceFileText(args.projectId, {
          area: args.area,
          path: args.path,
          filename: args.filename,
          content: args.content,
          mimeType: args.mimeType,
          version: args.version,
          expectedSha256: args.expectedSha256,
          summary: cleanSummary,
          agentRole: args.agentRole ?? (process.env.AR_SPECIALIST_ROLE?.trim() || undefined),
          agentLabel: args.agentLabel,
          waveId: args.waveId ?? (process.env.AR_WAVE_ID?.trim() || undefined),
          emitFileUpdatedEvent: args.emitFileUpdatedEvent,
        })
      },
    ),

    defineTool(
      'container_space_patch',
      'Apply targeted exact text replacements (edits: [{target, replacement}]) to a Cloud Space file by fileId with optimistic SHA-256 safety (expectedSha256), automatically copy-on-write forking immutable files into working/ and emitting a live file_updated SSE event.',
      z.object({
        projectId: z.string().min(1),
        fileId: z.string().min(1),
        edits: z.array(BridgeSpacePatchEditSchema).min(1).max(50),
        expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
        createWorkingCopy: z.boolean().default(true),
        targetPath: SafeRelativePathSchema.optional(),
        version: z.string().trim().min(1).max(64).optional(),
        summary: z.string().trim().max(1000).optional(),
        agentRole: z.string().trim().min(1).max(64).optional(),
        agentLabel: z.string().trim().min(1).max(120).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        emitFileUpdatedEvent: z.boolean().default(true),
      }),
      async (args) => {
        const { budget } = await getProfileAndBudget()
        const cleanSummary =
          args.summary !== undefined
            ? sanitizeEdgeText(args.summary, { maxChars: 1000 }) || undefined
            : undefined
        if (args.summary && cleanSummary !== args.summary) {
          const saved =
            Buffer.byteLength(args.summary, 'utf8') -
            Buffer.byteLength(cleanSummary ?? '', 'utf8')
          budget.recordSaved(saved)
        }
        return ctx.client.patchSpaceFileText(args.projectId, args.fileId, {
          edits: args.edits,
          expectedSha256: args.expectedSha256,
          createWorkingCopy: args.createWorkingCopy,
          targetPath: args.targetPath,
          version: args.version,
          summary: cleanSummary,
          agentRole: args.agentRole ?? (process.env.AR_SPECIALIST_ROLE?.trim() || undefined),
          agentLabel: args.agentLabel,
          waveId: args.waveId ?? (process.env.AR_WAVE_ID?.trim() || undefined),
          emitFileUpdatedEvent: args.emitFileUpdatedEvent,
        })
      },
    ),

    defineTool(
      'container_space_fetch_local',
      'Escape hatch ONLY for large binary files (scanned PDF, DOCX, XLSX, images, audio/video): downloads a single file on demand into a disposable per-turn temp folder (automatically purged at turn end). Prefer container_space_read for text/Markdown/JSON/CSV.',
      z.object({
        projectId: z.string().min(1),
        fileId: z.string().min(1),
        scope: z.enum(['project', 'shared_customer', 'shared_studio']).default('project'),
        filename: z.string().trim().min(1).max(260).optional(),
      }),
      async (args) => {
        const turnTempBase =
          process.env.AR_TURN_TEMP_DIR?.trim() ||
          path.join(os.tmpdir(), 'ar-turn-fetch', sanitizeSegment(args.projectId))
        await mkdir(turnTempBase, { recursive: true })

        let bytes: Uint8Array
        let sha256: string
        let contentType: string
        let resolvedFilename = args.filename

        if (args.scope === 'project') {
          if (!resolvedFilename) {
            try {
              const spaces = await ctx.client.getProjectSpaces(args.projectId)
              const found = spaces.projectFiles.find((f) => f.id === args.fileId)
              if (found) resolvedFilename = found.filename
            } catch {
              // ignore lookup failure
            }
          }
          const dl = await ctx.client.downloadFile(args.projectId, args.fileId)
          bytes = dl.bytes
          sha256 = dl.sha256
          contentType = dl.contentType
        } else {
          if (!resolvedFilename) {
            try {
              const spaces = await ctx.client.getProjectSpaces(args.projectId)
              const pool =
                args.scope === 'shared_studio' ? spaces.sharedStudio : spaces.sharedCustomer
              const found = pool.find((f) => f.id === args.fileId)
              if (found) resolvedFilename = found.filename
            } catch {
              // ignore lookup failure
            }
          }
          const dl = await ctx.client.downloadSpaceFile(args.fileId)
          bytes = dl.bytes
          sha256 = dl.sha256
          contentType = dl.contentType
        }

        const safeName = sanitizeSegment(resolvedFilename || `${args.fileId}.bin`)
        const uniqueDir = path.join(turnTempBase, sanitizeSegment(args.fileId))
        await mkdir(uniqueDir, { recursive: true })
        const localPath = path.join(uniqueDir, safeName)
        await writeFile(localPath, bytes)

        return {
          fileId: args.fileId,
          scope: args.scope,
          filename: safeName,
          mimeType: contentType,
          bytes: bytes.byteLength,
          sha256,
          localPath,
          disposableDir: turnTempBase,
        }
      },
    ),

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
      'Wait for the next customer message or card_response (clarification_form submissions, approval_gate decisions, and deliverable_bundle revision requests via request_changes including any revision creditHoldId) using SSE with automatic cursor catch-up fallback so local PC sleep/reconnects never lose replies.',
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
                evt.payload.kind === 'card_response' && evt.payload.cardId === args.cardId
              )
            }
            return (
              evt.actor.role === 'customer' &&
              (evt.payload.kind === 'text' || evt.payload.kind === 'card_response')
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
      'Send a proactive text message or workflow milestone update into the customer project timeline.',
      z.object({
        projectId: z.string().min(1),
        kind: z.enum(['text', 'milestone']).default('text'),
        body: z.string().min(1).optional(),
        format: z.enum(['plain', 'markdown']).default('markdown'),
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
        const eventInput: PostAgentEventInput = {
          idempotencyKey: args.idempotencyKey,
          payload: {
            kind: 'text',
            body: args.body,
            format: args.format,
            attachments: [],
            ...(lane ? { lane } : {}),
          },
        }
        const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
        return ctx.client.postEvent(args.projectId, filtered ?? eventInput)
      },
    ),

    defineTool(
      'container_post_card',
      'Post one of the 5 structured interactive cards (analysis_report, clarification_form, approval_gate, deliverable_bundle, vault_proposal) directly into the customer timeline.',
      z.object({
        projectId: z.string().min(1),
        cardId: z.string().min(1).optional(),
        card: InteractiveCardSchema,
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const { profile, budget } = await getProfileAndBudget()
        const eventInput: PostAgentEventInput = {
          idempotencyKey: args.idempotencyKey,
          payload: {
            kind: 'card',
            cardId: args.cardId,
            card: args.card,
          },
        }
        const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
        return ctx.client.postEvent(args.projectId, filtered ?? eventInput)
      },
    ),

    defineTool(
      'container_publish_deliverables',
      'Publish versioned deliverables as an atomic deliverable_bundle card (with optional verification matrix and atomic credit hold settlement). Accepts either existing Cloud Space fileId(s) written via container_space_write OR localPath(s) to upload.',
      z.object({
        projectId: z.string().min(1),
        version: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
        files: z
          .array(
            z
              .object({
                fileId: z.string().min(1).optional(),
                localPath: z.string().min(1).optional(),
                filename: z.string().min(1).optional(),
                mimeType: z.string().min(1).optional(),
                role: z.string().optional(),
                description: z.string().optional(),
              })
              .refine((f) => Boolean(f.fileId || f.localPath), {
                message: 'Each deliverable file requires either fileId (Cloud Space) or localPath',
              }),
          )
          .min(1),
        matrix: DeliverableMatrixSchema.optional(),
        revisionNumber: z.number().int().nonnegative().optional(),
        includedRevisionsRemaining: z.number().int().nonnegative().optional(),
        nextRevisionFeeCredits: z.number().int().nonnegative().optional(),
        settleHoldId: z.string().min(1).optional(),
        contributors: z.array(CardContributorSchema).max(16).optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const uploadedRefs: Array<{
          fileId: string
          role?: string
          description?: string
        }> = []
        const safeVersion = sanitizeSegment(args.version)

        for (const item of args.files) {
          if (item.fileId) {
            uploadedRefs.push({
              fileId: item.fileId,
              role: item.role,
              description: item.description,
            })
            continue
          }
          const resolvedLocal = path.resolve(item.localPath!)
          const data = await readFile(resolvedLocal)
          const filename = sanitizeSegment(item.filename ?? path.basename(resolvedLocal))
          const remotePath = `${safeVersion}/${filename}`
          const uploaded = await ctx.client.uploadFile(args.projectId, {
            area: 'deliverables',
            path: remotePath,
            filename,
            mimeType: item.mimeType ?? inferMimeType(filename),
            version: args.version,
            data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          })
          uploadedRefs.push({
            fileId: uploaded.file.id,
            role: item.role,
            description: item.description,
          })
        }

        const { budget } = await getProfileAndBudget()
        const sanitizedDeliverables = sanitizePublishDeliverablesInput(
          {
            version: args.version,
            title: args.title,
            summary: args.summary,
            files: uploadedRefs,
            matrix: args.matrix,
            revisionNumber: args.revisionNumber,
            includedRevisionsRemaining: args.includedRevisionsRemaining,
            nextRevisionFeeCredits: args.nextRevisionFeeCredits,
            settleHoldId: args.settleHoldId,
            contributors: args.contributors,
            idempotencyKey: args.idempotencyKey,
          },
          budget,
        )
        return ctx.client.publishDeliverables(args.projectId, sanitizedDeliverables)
      },
    ),

    defineTool(
      'container_propose_vault',
      'Propose structured reusable assets extracted during the project as a vault_proposal card for 1-click customer approval into their Vault.',
      z.object({
        projectId: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
        targetProfileId: z.string().min(1).optional(),
        items: z.array(VaultProposalItemSchema).min(1),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.proposeVault(args.projectId, {
          title: args.title,
          summary: args.summary,
          targetProfileId: args.targetProfileId,
          items: args.items,
          idempotencyKey: args.idempotencyKey,
        })
      },
    ),

    defineTool(
      'container_list_annotations',
      'List structured customer/agent annotations on project artifacts, optionally filtered by targetId, status, or batchId.',
      z.object({
        projectId: z.string().min(1),
        targetId: z.string().min(1).max(128).optional(),
        status: z.enum(ANNOTATION_STATUSES).optional(),
        batchId: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.listAnnotations(args.projectId, {
          targetId: args.targetId,
          status: args.status,
          batchId: args.batchId,
        })
      },
    ),

    defineTool(
      'container_update_annotation',
      'Update triage metadata or status on a single project annotation (status, triageDecision, batchId, specialistRole, resolutionNote).',
      z.object({
        projectId: z.string().min(1),
        annotationId: z.string().min(1),
        status: z.enum(ANNOTATION_STATUSES).optional(),
        triageDecision: z.enum(TRIAGE_DECISIONS).nullable().optional(),
        batchId: z.string().min(1).max(128).nullable().optional(),
        specialistRole: z.string().min(1).max(64).nullable().optional(),
        resolutionNote: z.string().max(2000).nullable().optional(),
      }),
      async (args) => {
        return ctx.client.updateAnnotation(args.projectId, args.annotationId, {
          status: args.status,
          triageDecision: args.triageDecision,
          batchId: args.batchId,
          specialistRole: args.specialistRole,
          resolutionNote: args.resolutionNote,
        })
      },
    ),

    defineTool(
      'container_resolve_annotations',
      'Atomically update 1..100 annotations to triaged, in_progress, resolved, or dismissed and emit an annotation_resolution timeline event.',
      z.object({
        projectId: z.string().min(1),
        annotationIds: z.array(z.string().min(1)).min(1).max(100),
        status: z.enum(['triaged', 'in_progress', 'resolved', 'dismissed']),
        triageDecision: z.enum(TRIAGE_DECISIONS).optional(),
        specialistRole: z.string().min(1).max(64).optional(),
        note: z.string().max(2000).optional(),
        targetAnchor: ArtifactAnchorSchema.optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.resolveAnnotations(args.projectId, {
          annotationIds: args.annotationIds,
          status: args.status,
          triageDecision: args.triageDecision,
          specialistRole: args.specialistRole,
          note: args.note,
          targetAnchor: args.targetAnchor,
          idempotencyKey: args.idempotencyKey,
        })
      },
    ),

    defineTool(
      'container_dispatch_specialist',
      'Atomically enqueue a disjoint parallel specialist worker job into .ar-studio-dispatches/<dispatchId>.json (with optional waveId manifest) for bounded concurrent background execution.',
      z.object({
        projectId: z.string().min(1),
        specialistRole: z.string().trim().min(1).max(64),
        taskType: z.enum(['analyze', 'draft', 'revise', 'propose_vault', 'assemble', 'custom']),
        summary: z.string().trim().min(1).max(4000),
        workItemId: z.string().trim().min(1).max(128).optional(),
        targetScope: SafeRelativePathSchema,
        annotationIds: z.array(z.string().min(1)).max(100).optional(),
        triggerEventSeqs: z.array(z.number().int().nonnegative()).max(100).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        dispatchId: z.string().trim().min(1).max(128).optional(),
        wavePhase: z.enum(['writers', 'qa', 'rewrite', 'assemble']).optional(),
        challengeRound: z.number().int().positive().optional(),
      }),
      async (args) => {
        const projectDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        const canonicalScope = args.targetScope.startsWith('working/')
          ? args.targetScope
          : `working/${args.targetScope}`
        const relUnderWorking = canonicalScope.slice('working/'.length)
        // Enforce containment inside <projectDir>/working/
        resolveSafeSandboxPath(projectDir, 'working', relUnderWorking)

        const dispatchId = sanitizeSegment(
          args.dispatchId ?? `dsp_${Date.now()}_${randomUUID().slice(0, 8)}`,
        )
        const waveId = args.waveId ? sanitizeSegment(args.waveId) : undefined
        const dispatchPath = resolveSafeSandboxPath(
          projectDir,
          '.ar-studio-dispatches',
          `${dispatchId}.json`,
        )
        const requestedAt = new Date().toISOString()

        const payload = {
          dispatchId,
          ...(waveId ? { waveId } : {}),
          taskType: args.taskType,
          specialistRole: args.specialistRole,
          ...(args.workItemId ? { workItemId: args.workItemId } : {}),
          targetScope: canonicalScope,
          ...(args.annotationIds ? { annotationIds: args.annotationIds } : {}),
          ...(args.triggerEventSeqs ? { triggerEventSeqs: args.triggerEventSeqs } : {}),
          ...(args.wavePhase ? { wavePhase: args.wavePhase } : {}),
          ...(args.challengeRound ? { challengeRound: args.challengeRound } : {}),
          summary: args.summary,
          requestedAt,
          source: 'coordinator' as const,
        }

        await mkdir(path.dirname(dispatchPath), { recursive: true })
        const tmpDispatch = `${dispatchPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
        await writeFile(tmpDispatch, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
        await rename(tmpDispatch, dispatchPath)

        if (waveId) {
          const wavePath = resolveSafeSandboxPath(projectDir, '.ar-studio-waves', `${waveId}.json`)
          await mkdir(path.dirname(wavePath), { recursive: true })
          let existing: Record<string, unknown> & {
            waveId?: string
            projectId?: string
            createdAt?: string
            assembleQueued?: boolean
            dispatchIds?: string[]
            annotationIds?: string[]
          } | null = null
          try {
            existing = JSON.parse(await readFile(wavePath, 'utf8'))
          } catch {
            existing = null
          }
          const dispatchIds = Array.from(
            new Set([...(Array.isArray(existing?.dispatchIds) ? existing.dispatchIds : []), dispatchId]),
          )
          const annotationIds = Array.from(
            new Set([
              ...(Array.isArray(existing?.annotationIds) ? existing.annotationIds : []),
              ...(args.annotationIds ?? []),
            ]),
          )
          const waveDoc = {
            ...(existing ?? {}),
            waveId,
            projectId: existing?.projectId ?? args.projectId,
            createdAt: existing?.createdAt ?? requestedAt,
            assembleQueued: existing?.assembleQueued ?? false,
            dispatchIds,
            annotationIds,
          }
          const tmpWave = `${wavePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
          await writeFile(tmpWave, `${JSON.stringify(waveDoc, null, 2)}\n`, 'utf8')
          await rename(tmpWave, wavePath)
        }

        return {
          queued: true,
          dispatchId,
          waveId: waveId ?? null,
          dispatchFile: dispatchPath,
          targetScope: canonicalScope,
          specialistRole: args.specialistRole,
        }
      },
    ),

    defineTool(
      'container_post_team_event',
      'Emit a structured multi-agent collaboration or canvas telemetry event (team_activity, agent_handoff, agent_challenge, canvas_activity, or file_updated) with optional actor attribution metadata.',
      z.object({
        projectId: z.string().min(1),
        actor: PostAgentEventActorInputSchema.optional(),
        payload: z.discriminatedUnion('kind', [
          TeamActivityEventBodySchema,
          AgentHandoffEventBodySchema,
          AgentChallengeEventBodySchema,
          CanvasActivityEventBodySchema,
          FileUpdatedEventBodySchema,
        ]),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const rawLane = process.env.AR_WATCH_LANE?.trim()
        const envLane: 'frontdesk' | 'worker' | undefined =
          rawLane === 'frontdesk' || rawLane === 'worker' ? rawLane : undefined
        const envRole = process.env.AR_SPECIALIST_ROLE?.trim() || undefined
        const envWaveId = process.env.AR_WAVE_ID?.trim() || undefined
        const envDispatchId = process.env.AR_DISPATCH_ID?.trim() || undefined

        const p = args.payload
        const inferredRole =
          args.actor?.agentRole ??
          ('agentRole' in p ? p.agentRole : 'challengerRole' in p ? p.challengerRole : 'fromRole' in p ? p.fromRole : undefined) ??
          envRole
        const inferredLabel =
          args.actor?.agentLabel ??
          ('agentLabel' in p ? p.agentLabel : 'challengerLabel' in p ? p.challengerLabel : 'fromLabel' in p ? p.fromLabel : undefined)
        const inferredWaveId = args.actor?.waveId ?? p.waveId ?? envWaveId
        const inferredDispatchId =
          args.actor?.dispatchId ??
          ('dispatchId' in p ? p.dispatchId : undefined) ??
          envDispatchId

        const actor =
          args.actor || inferredRole || inferredLabel || inferredWaveId || inferredDispatchId
            ? {
                ...(args.actor?.name ? { name: args.actor.name } : {}),
                ...(inferredRole ? { agentRole: inferredRole } : {}),
                ...(inferredLabel ? { agentLabel: inferredLabel } : {}),
                ...(inferredWaveId ? { waveId: inferredWaveId } : {}),
                ...(inferredDispatchId ? { dispatchId: inferredDispatchId } : {}),
              }
            : undefined

        const payload =
          !p.lane && envLane
            ? { ...p, lane: envLane }
            : p

        const { profile, budget } = await getProfileAndBudget()
        const eventInput: PostAgentEventInput = {
          idempotencyKey: args.idempotencyKey,
          ...(actor ? { actor } : {}),
          payload,
        }
        const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
        if (!filtered) {
          return {
            filtered: true,
            reason: 'edge_filter',
            tier: profile.tier,
            kind: p.kind,
            bytesSaved: budget.bytesSaved,
          }
        }
        return ctx.client.postEvent(args.projectId, filtered)
      },
    ),
  ]
}

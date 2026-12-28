// The 31 MCP tools exposed by `@agentrouter-top/agent-bridge` for any local AI Agent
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
  ArtifactKindSchema,
  BridgeSpaceOrganizeOperationSchema,
  BridgeSpacePatchEditSchema,
  CanvasActivityEventBodySchema,
  CardContributorSchema,
  DIR_INDEX_LIMITS,
  DeliverableMatrixSchema,
  DEFAULT_LANE_QUOTA_MESSAGES,
  FileUpdatedEventBodySchema,
  InteractiveCardSchema,
  MilestoneStatusSchema,
  PostAgentEventActorInputSchema,
  ProjectStatusSchema,
  SafeRelativePathSchema,
  TRIAGE_DECISIONS,
  TeamActivityEventBodySchema,
  VaultProposalItemSchema,
  buildCompactDirectoryIndexSummary,
  escapeUntrustedIndexLabel,
  estimateContainerPricing,
  resolveCliStreamProfile,
  validateContainerManifest,
  type BridgeExternalRefFileDescriptor,
  type CliStreamProfile,
  type DirectoryIndex,
  type EventAttachment,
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
import {
  FetchDiskCache,
  isValidSha256Hex,
  renameFileWithRetry,
  resolveFetchCacheConfig,
} from './fetch-cache.ts'
import type { HeartbeatManager } from './heartbeat.ts'
import {
  resolveSafeSandboxPath,
  sanitizeDeliverableFilename,
  sanitizeDeliverableRelativePath,
  sanitizeSegment,
} from './path-safety.ts'
import {
  getProjectSandboxDir,
  readProjectCursor,
  syncProjectSandbox,
  writeProjectCursor,
} from './sandbox.ts'
import { readLeaseContext } from './watch/lease-manager.ts'
import { createArtifactTools } from './tools-artifacts.ts'
import { createCanvasFeedbackTools } from './tools-canvas-feedback.ts'
import { loadDocCiConfig, runSandboxDocCi, type ExternalCiTextTarget } from './doc-ci.ts'
import { createDocQualityTools } from './tools-doc-quality.ts'
import { createImTools } from './tools-im.ts'
import { createMeshTools } from './tools-mesh.ts'
import { createOfficeVerifyTools } from './tools-office-verify.ts'
import { createPersonaTools } from './tools-personas.ts'
import { createPulseTools } from './tools-pulse.ts'
import { createSignalTools } from './tools-signals.ts'

export * from './tools-artifacts.ts'
export * from './tools-doc-quality.ts'
export * from './tools-im.ts'
export * from './tools-mesh.ts'
export * from './tools-office-verify.ts'
export * from './tools-personas.ts'
export * from './tools-pulse.ts'

export {
  BridgeCanvasFocusResponseSchema,
  BridgeReportFeedbackResponseSchema,
  CanvasFocusPayloadSchema,
  CanvasFocusViewSchema,
  ContainerCanvasFocusInputSchema,
  ContainerReportFeedbackInputSchema,
  FeedbackRecordSchema,
  createCanvasFeedbackTools,
  type BridgeCanvasFocusResponse,
  type BridgeReportFeedbackResponse,
  type CanvasFocusPayload,
  type CanvasFocusView,
  type ContainerCanvasFocusInput,
  type ContainerReportFeedbackInput,
  type FeedbackRecord,
} from './tools-canvas-feedback.ts'
export * from './tools-signals.ts'

export interface BridgeToolContext {
  client: AgentBridgeClient
  heartbeats: HeartbeatManager
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
  fetchCacheDir?: string
  fetchCacheMaxBytes?: number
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
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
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

const FETCH_BATCH_CONCURRENCY = 4
const MAX_SUMMARY_EXTENSIONS = 10
const MAX_SUMMARY_FOLDERS = 10
const MAX_SUMMARY_LARGEST_FILES = 10

const sharedFetchCaches = new Map<string, FetchDiskCache>()

function getFetchDiskCache(ctx: BridgeToolContext): FetchDiskCache {
  const resolved = resolveFetchCacheConfig({
    cacheDir: ctx.fetchCacheDir,
    maxBytes: ctx.fetchCacheMaxBytes,
  })
  const key = `${resolved.cacheDir}\0${resolved.maxBytes}`
  let cache = sharedFetchCaches.get(key)
  if (!cache) {
    cache = new FetchDiskCache(resolved)
    sharedFetchCaches.set(key, cache)
  }
  return cache
}

function bytesToMb(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2))
}

function normalizeExtensionFilter(extensions?: readonly string[]): string[] {
  if (!extensions || extensions.length === 0) return []
  const normalized = new Set<string>()
  for (const raw of extensions) {
    const cleaned = raw.trim().replace(/^\.+/, '').toLowerCase()
    if (cleaned) {
      normalized.add(`.${cleaned}`)
    }
  }
  return [...normalized]
}

function filenameMatchesExtensions(filename: string, normalizedExts: readonly string[]): boolean {
  if (normalizedExts.length === 0) return true
  const lower = filename.toLowerCase()
  return normalizedExts.some((ext) => lower.length > ext.length && lower.endsWith(ext))
}

function extractExtensionBucket(filename: string): string {
  const ext = path.posix.extname(filename).toLowerCase()
  return ext || '(no-ext)'
}

function extractFolderPrefix(folder: string): string {
  const segments = folder.replace(/\\/g, '/').split('/').filter(Boolean)
  if (segments.length === 0) return '(root)'
  return segments.slice(0, 2).join('/')
}

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex
      nextIndex += 1
      if (idx >= items.length) return
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(runners)
  return results
}

async function writeFileAtomicSimple(destPath: string, bytes: Uint8Array): Promise<void> {
  await mkdir(path.dirname(destPath), { recursive: true })
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, bytes)
  await renameFileWithRetry(tmpPath, destPath)
}

function rethrowIfReadOnlyExternalRef(err: unknown): never {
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

export const BRIDGE_MCP_TOOL_COUNT = 55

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
      // Propagate fresh Watch daemon lease epoch to fenced MCP bridge writes (even in warm sessions)
      if (
        name !== 'container_claim_project' &&
        name !== 'container_release_project' &&
        parsed &&
        typeof parsed === 'object' &&
        'projectId' in parsed &&
        typeof (parsed as { projectId?: unknown }).projectId === 'string' &&
        typeof ctx.client.setProjectLeaseEpoch === 'function'
      ) {
        const pid = (parsed as { projectId: string }).projectId
        try {
          const leaseCtx = await readLeaseContext(
            getProjectSandboxDir(ctx.workDir, pid, sandboxOpts),
          )
          if (leaseCtx && leaseCtx.projectId === pid) {
            ctx.client.setProjectLeaseEpoch(pid, leaseCtx.leaseEpoch)
          }
        } catch {
          // Best-effort lease context sync; never block MCP tool execution on invalid local path
        }
      }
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
          claimed.leaseEpoch,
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
      'Cloud-First Space listing with large-catalog intelligence: use summaryOnly=true first to inspect area/folder/extension breakdowns and largest files in <3 KB (even on 500–2,000+ file dumps), then filter selectively via query, extensions, folder, area, scope (including read-only external_ref mounts), and limit/offset pagination — zero local disk sync required.',
      z.object({
        projectId: z.string().min(1),
        scope: z.enum(['all', 'project', 'shared_customer', 'shared_studio', 'external_ref']).default('all'),
        area: z.enum(['inputs', 'working', 'deliverables']).optional(),
        folder: z.string().max(256).optional(),
        query: z.string().max(256).optional(),
        extensions: z.array(z.string().trim().min(1).max(32)).max(50).optional(),
        summaryOnly: z.boolean().default(false),
        includeDirectoryIndexDetail: z.boolean().default(false),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).default(0),
      }),
      async (args) => {
        type ProjectSpaceEntry = {
          fileId: string
          scope: 'project'
          area: string
          folder: string
          path: string
          originalRelativePath?: string | null
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          version: string | null
          uploadedBy: string
          updatedAt: string
        }
        type SharedSpaceEntryBase = {
          fileId: string
          folder: string
          path: string
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          description: string | null
          updatedAt: string
        }
        type SharedCustomerSpaceEntry = SharedSpaceEntryBase & { scope: 'shared_customer' }
        type SharedStudioSpaceEntry = SharedSpaceEntryBase & { scope: 'shared_studio' }
        type ExternalRefSpaceEntry = {
          fileId: string
          refId: string
          scope: 'external_ref'
          readOnly: true
          sourceKind: 'personal_space' | 'project'
          sourceProjectId: string | null
          mountName: string
          mountRelPath: string
          folder: string
          path: string
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          downloadPath: string
        }

        let projectFiles: ProjectSpaceEntry[] = []
        let sharedCustomer: SharedCustomerSpaceEntry[] = []
        let sharedStudio: SharedStudioSpaceEntry[] = []
        let externalRefs: ExternalRefSpaceEntry[] = []
        let rawDirectoryIndex: DirectoryIndex | null = null

        const folderOf = (p: string): string => {
          const clean = p.replace(/\\/g, '/')
          const idx = clean.lastIndexOf('/')
          return idx > 0 ? clean.slice(0, idx) : ''
        }

        const mapExternalRefEntry = (ref: BridgeExternalRefFileDescriptor): ExternalRefSpaceEntry => {
          const cleanRel = ref.mountRelPath.replace(/\\/g, '/')
          const displayPath = `external/${ref.mountName}/${cleanRel}`
          return {
            fileId: ref.sourceFileId,
            refId: ref.refId,
            scope: 'external_ref',
            readOnly: true,
            sourceKind: ref.sourceKind,
            sourceProjectId: ref.sourceProjectId ?? null,
            mountName: ref.mountName,
            mountRelPath: cleanRel,
            folder: folderOf(displayPath),
            path: displayPath,
            filename: ref.filename,
            mimeType: ref.mimeType,
            bytes: ref.bytes,
            sha256: ref.sha256,
            downloadPath: ref.downloadPath,
          }
        }

        try {
          const spaces = await ctx.client.getProjectSpaces(args.projectId)
          projectFiles = spaces.projectFiles.map((f) => ({
            fileId: f.id,
            scope: 'project' as const,
            area: f.area,
            folder: folderOf(f.path),
            path: f.path,
            originalRelativePath: f.originalRelativePath ?? null,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.bytes,
            sha256: f.sha256,
            version: f.version ?? null,
            uploadedBy: f.uploadedBy,
            updatedAt: f.updatedAt ?? f.createdAt,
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
          externalRefs = (spaces.externalRefs ?? []).map(mapExternalRefEntry)
          rawDirectoryIndex = spaces.directoryIndex ?? null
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
            updatedAt: f.updatedAt ?? f.createdAt,
          }))
          externalRefs = (sb.externalRefs ?? []).map(mapExternalRefEntry)
          rawDirectoryIndex = sb.directoryIndex ?? null
        }

        const folderFilter =
          args.folder
            ?.trim()
            .replace(/\\/g, '/')
            .replace(/^\/+|\/+$/g, '')
            .toLowerCase() || null
        const matchesFolder = (p: string, area?: string): boolean => {
          if (!folderFilter) return true
          const normPath = p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
          if (normPath === folderFilter || normPath.startsWith(`${folderFilter}/`)) {
            return true
          }
          if (area) {
            const areaPrefixed = `${area.toLowerCase()}/${normPath}`
            if (areaPrefixed === folderFilter || areaPrefixed.startsWith(`${folderFilter}/`)) {
              return true
            }
          }
          return false
        }

        const queryFilter = args.query?.trim().toLowerCase() || null
        const matchesQuery = (entry: { filename: string; path: string; folder: string; area?: string }): boolean => {
          if (!queryFilter) return true
          if (entry.filename.toLowerCase().includes(queryFilter)) return true
          if (entry.path.replace(/\\/g, '/').toLowerCase().includes(queryFilter)) return true
          if (entry.folder.toLowerCase().includes(queryFilter)) return true
          if (entry.area && `${entry.area}/${entry.path.replace(/\\/g, '/')}`.toLowerCase().includes(queryFilter)) {
            return true
          }
          return false
        }

        const normalizedExts = normalizeExtensionFilter(args.extensions)
        const matchesExt = (filename: string): boolean =>
          filenameMatchesExtensions(filename, normalizedExts)

        const filteredProject =
          args.scope === 'all' || args.scope === 'project'
            ? projectFiles.filter(
                (f) =>
                  (!args.area || f.area === args.area) &&
                  matchesFolder(f.path, f.area) &&
                  matchesQuery(f) &&
                  matchesExt(f.filename),
              )
            : []
        const filteredSharedCustomer =
          args.scope === 'all' || args.scope === 'shared_customer'
            ? sharedCustomer.filter(
                (f) => matchesFolder(f.path) && matchesQuery(f) && matchesExt(f.filename),
              )
            : []
        const filteredSharedStudio =
          args.scope === 'all' || args.scope === 'shared_studio'
            ? sharedStudio.filter(
                (f) => matchesFolder(f.path) && matchesQuery(f) && matchesExt(f.filename),
              )
            : []
        const filteredExternalRefs =
          args.scope === 'all' || args.scope === 'external_ref'
            ? externalRefs.filter(
                (f) =>
                  (matchesFolder(f.path) ||
                    matchesFolder(f.mountRelPath) ||
                    matchesFolder(`${f.mountName}/${f.mountRelPath}`)) &&
                  matchesQuery(f) &&
                  matchesExt(f.filename),
              )
            : []

        const allMatched: Array<
          ProjectSpaceEntry | SharedCustomerSpaceEntry | SharedStudioSpaceEntry | ExternalRefSpaceEntry
        > = [...filteredProject, ...filteredSharedCustomer, ...filteredSharedStudio, ...filteredExternalRefs]

        if (args.summaryOnly) {
          let totalBytes = 0
          const areaAgg: Record<string, { count: number; bytes: number }> = {
            inputs: { count: 0, bytes: 0 },
            working: { count: 0, bytes: 0 },
            deliverables: { count: 0, bytes: 0 },
            shared_customer: { count: 0, bytes: 0 },
            shared_studio: { count: 0, bytes: 0 },
            ...(filteredExternalRefs.length > 0 ? { external_ref: { count: 0, bytes: 0 } } : {}),
          }
          const extAgg = new Map<string, { count: number; bytes: number }>()
          const folderAgg = new Map<string, { count: number; bytes: number }>()

          for (const item of allMatched) {
            totalBytes += item.bytes
            const areaKey = item.scope === 'project' ? item.area : item.scope
            const areaBucket = areaAgg[areaKey] ?? (areaAgg[areaKey] = { count: 0, bytes: 0 })
            areaBucket.count += 1
            areaBucket.bytes += item.bytes

            const extKey = extractExtensionBucket(item.filename)
            const extBucket = extAgg.get(extKey) ?? { count: 0, bytes: 0 }
            extBucket.count += 1
            extBucket.bytes += item.bytes
            extAgg.set(extKey, extBucket)

            const folderKey = extractFolderPrefix(item.folder)
            const folderBucket = folderAgg.get(folderKey) ?? { count: 0, bytes: 0 }
            folderBucket.count += 1
            folderBucket.bytes += item.bytes
            folderAgg.set(folderKey, folderBucket)
          }

          const byArea: Record<string, { count: number; bytes: number; mb: number }> = {}
          for (const [k, v] of Object.entries(areaAgg)) {
            byArea[k] = { count: v.count, bytes: v.bytes, mb: bytesToMb(v.bytes) }
          }

          const byExtension = [...extAgg.entries()]
            .sort((a, b) => b[1].count - a[1].count || b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))
            .slice(0, MAX_SUMMARY_EXTENSIONS)
            .map(([extension, v]) => ({
              extension,
              count: v.count,
              mb: bytesToMb(v.bytes),
            }))

          const byFolder = [...folderAgg.entries()]
            .sort((a, b) => b[1].count - a[1].count || b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))
            .slice(0, MAX_SUMMARY_FOLDERS)
            .map(([folder, v]) => ({
              folder,
              count: v.count,
              mb: bytesToMb(v.bytes),
            }))

          const largestFiles = [...allMatched]
            .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
            .slice(0, MAX_SUMMARY_LARGEST_FILES)
            .map((item) => ({
              fileId: item.fileId,
              scope: item.scope,
              ...(item.scope === 'project' ? { area: item.area } : {}),
              ...(item.scope === 'external_ref' ? { readOnly: true as const, refId: item.refId } : {}),
              path: item.path,
              bytes: item.bytes,
              mb: bytesToMb(item.bytes),
            }))

          const baseSummary: Record<string, unknown> = {
            projectId: args.projectId,
            summaryOnly: true,
            totalFiles: allMatched.length,
            totalBytes,
            totalMb: bytesToMb(totalBytes),
            byArea,
            byExtension,
            byFolder,
            largestFiles,
          }

          const isUnfilteredProjectSummary =
            (args.scope === 'all' || args.scope === 'project') &&
            !args.area &&
            !args.folder &&
            !args.query &&
            normalizedExts.length === 0

          if (isUnfilteredProjectSummary && rawDirectoryIndex) {
            if (args.includeDirectoryIndexDetail) {
              return {
                ...baseSummary,
                directoryIndex: rawDirectoryIndex,
              }
            }

            const MAX_SUMMARY_BYTES = DIR_INDEX_LIMITS.SUMMARY_ONLY_MAX_BYTES
            for (const topCap of [3, 1, 0]) {
              const candidate = {
                ...baseSummary,
                directoryIndex: buildCompactDirectoryIndexSummary(rawDirectoryIndex, topCap),
              }
              if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') < MAX_SUMMARY_BYTES) {
                return candidate
              }
            }

            // Extreme CJK long-path / dot-in-title stress fallback: trim verbose extension, folder & path
            // labels while preserving exact numeric counts + `directoryIndex` strictly < 3 KB UTF-8.
            const trimmedExtensions = byExtension.map((e) => ({
              ...e,
              extension: escapeUntrustedIndexLabel(e.extension, 16),
            }))
            const trimmedFolders = byFolder.map((f) => ({
              ...f,
              folder: escapeUntrustedIndexLabel(f.folder, 24),
            }))
            const trimmedLargest = largestFiles.map((item) => ({
              ...item,
              path: escapeUntrustedIndexLabel(item.path, 28),
            }))
            const compactDirIndex = buildCompactDirectoryIndexSummary(rawDirectoryIndex, 0)
            for (const [extCap, listCap] of [
              [10, 10],
              [10, 6],
              [6, 3],
              [3, 1],
              [3, 0],
              [0, 0],
            ] as const) {
              const compactCandidate = {
                ...baseSummary,
                byExtension: trimmedExtensions.slice(0, extCap),
                byFolder: trimmedFolders.slice(0, listCap),
                largestFiles: trimmedLargest.slice(0, listCap),
                directoryIndex: compactDirIndex,
              }
              if (Buffer.byteLength(JSON.stringify(compactCandidate), 'utf8') < MAX_SUMMARY_BYTES) {
                return compactCandidate
              }
            }
          }

          return baseSummary
        }

        const totalMatched = allMatched.length
        const offset = args.offset
        const limit = args.limit
        const page =
          limit !== undefined
            ? allMatched.slice(offset, offset + limit)
            : offset > 0
              ? allMatched.slice(offset)
              : allMatched

        const pagedProject: ProjectSpaceEntry[] = []
        const pagedSharedCustomer: SharedCustomerSpaceEntry[] = []
        const pagedSharedStudio: SharedStudioSpaceEntry[] = []
        const pagedExternalRefs: ExternalRefSpaceEntry[] = []

        for (const item of page) {
          if (item.scope === 'project') {
            pagedProject.push(item)
          } else if (item.scope === 'shared_customer') {
            pagedSharedCustomer.push(item)
          } else if (item.scope === 'shared_studio') {
            pagedSharedStudio.push(item)
          } else {
            pagedExternalRefs.push(item)
          }
        }

        const hasMore = offset + page.length < totalMatched
        const nextOffset = hasMore ? offset + page.length : null

        return {
          projectId: args.projectId,
          projectFiles: pagedProject,
          sharedCustomer: pagedSharedCustomer,
          sharedStudio: pagedSharedStudio,
          externalRefs: pagedExternalRefs,
          totalCount: totalMatched,
          totalMatched,
          returned: page.length,
          offset,
          limit: limit ?? null,
          hasMore,
          nextOffset,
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
        try {
          return await ctx.client.writeSpaceFileText(args.projectId, {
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
        } catch (err) {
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
          rethrowIfReadOnlyExternalRef(err)
        }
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
        try {
          return await ctx.client.patchSpaceFileText(args.projectId, args.fileId, {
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
        } catch (err) {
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
          rethrowIfReadOnlyExternalRef(err)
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
          rethrowIfReadOnlyExternalRef(err)
        }
      },
    ),

    defineTool(
      'container_space_fetch_local',
      'Selective local fetch for binary documents (DOCX, XLSX, PDF, images, media): supports single fileId OR batch fileIds (1–25 files fetched concurrently at concurrency 4), including read-only external_ref mounts (explicit scope or auto-detected by fileId), backed by a bounded content-addressed SHA-256 disk cache deduplicated across projects and copied safely into the disposable per-turn temp folder. Prefer container_space_read for text/Markdown/JSON/CSV.',
      z
        .object({
          projectId: z.string().min(1),
          fileId: z.string().min(1).optional(),
          fileIds: z.array(z.string().min(1)).min(1).max(25).optional(),
          scope: z.enum(['project', 'shared_customer', 'shared_studio', 'external_ref']).default('project'),
          filename: z.string().trim().min(1).max(260).optional(),
        })
        .refine((v) => Boolean(v.fileId || (v.fileIds && v.fileIds.length > 0)), {
          message: 'Either fileId or fileIds (1-25 items) is required.',
        })
        .refine((v) => !(v.fileId && v.fileIds && v.fileIds.length > 0), {
          message: 'Provide either fileId (single) or fileIds (batch), not both.',
        }),
      async (args) => {
        const turnTempBase = path.resolve(
          process.env.AR_TURN_TEMP_DIR?.trim() ||
            path.join(os.tmpdir(), 'ar-turn-fetch', sanitizeSegment(args.projectId)),
        )
        await mkdir(turnTempBase, { recursive: true })

        const fetchCache = getFetchDiskCache(ctx)
        const metaById = new Map<string, { filename: string; sha256: string; mimeType: string }>()
        const externalRefByFileId = new Map<string, BridgeExternalRefFileDescriptor>()

        try {
          const spaces = await ctx.client.getProjectSpaces(args.projectId)
          if (args.scope === 'project') {
            for (const f of spaces.projectFiles) {
              metaById.set(f.id, { filename: f.filename, sha256: f.sha256, mimeType: f.mimeType })
            }
            for (const ref of spaces.externalRefs ?? []) {
              if (!externalRefByFileId.has(ref.sourceFileId)) {
                externalRefByFileId.set(ref.sourceFileId, ref)
              }
            }
          } else if (args.scope === 'external_ref') {
            for (const ref of spaces.externalRefs ?? []) {
              if (!externalRefByFileId.has(ref.sourceFileId)) {
                externalRefByFileId.set(ref.sourceFileId, ref)
              }
            }
          } else {
            const pool =
              args.scope === 'shared_studio' ? spaces.sharedStudio : spaces.sharedCustomer
            for (const f of pool) {
              metaById.set(f.id, { filename: f.filename, sha256: f.sha256, mimeType: f.mimeType })
            }
          }
        } catch (err) {
          if (
            (args.scope === 'project' || args.scope === 'external_ref') &&
            err instanceof BridgeHttpError &&
            err.status === 404
          ) {
            try {
              const sb = await ctx.client.getSandbox(args.projectId)
              if (args.scope === 'project') {
                for (const f of sb.files) {
                  metaById.set(f.id, { filename: f.filename, sha256: f.sha256, mimeType: f.mimeType })
                }
              }
              for (const ref of sb.externalRefs ?? []) {
                if (!externalRefByFileId.has(ref.sourceFileId)) {
                  externalRefByFileId.set(ref.sourceFileId, ref)
                }
              }
            } catch {
              // Non-fatal: proceed directly to download without cached SHA-256 pre-lookup
            }
          }
          // Non-fatal metadata lookup error: still allow direct download fallback
        }

        interface FetchedLocalFile {
          fileId: string
          scope: 'project' | 'shared_customer' | 'shared_studio' | 'external_ref'
          readOnly?: true
          refId?: string
          filename: string
          mimeType: string
          bytes: number
          sha256: string
          localPath: string
          disposableDir: string
          cacheHit: boolean
        }

        const fetchSingle = async (
          fileId: string,
          overrideFilename?: string,
        ): Promise<FetchedLocalFile> => {
          let effectiveScope: 'project' | 'shared_customer' | 'shared_studio' | 'external_ref' =
            args.scope
          let extRef: BridgeExternalRefFileDescriptor | undefined

          if (args.scope === 'external_ref') {
            extRef = externalRefByFileId.get(fileId)
            if (!extRef) {
              throw new BridgeHttpError(
                404,
                'external_ref_not_found',
                `Mounted external reference file not found in project ${args.projectId}: ${fileId}`,
              )
            }
          } else if (
            args.scope === 'project' &&
            !metaById.has(fileId) &&
            externalRefByFileId.has(fileId)
          ) {
            effectiveScope = 'external_ref'
            extRef = externalRefByFileId.get(fileId)
          }

          const meta =
            effectiveScope === 'external_ref' && extRef
              ? { filename: extRef.filename, sha256: extRef.sha256, mimeType: extRef.mimeType }
              : metaById.get(fileId)
          const rawSafeName = sanitizeSegment(overrideFilename || meta?.filename || `${fileId}.bin`)
          const safeName = rawSafeName.startsWith('..') ? rawSafeName.replace(/^\.+/, '_') : rawSafeName
          const rawSafeFileDir = sanitizeSegment(fileId)
          const safeFileDir = rawSafeFileDir.startsWith('..')
            ? rawSafeFileDir.replace(/^\.+/, '_')
            : rawSafeFileDir
          const localPath = resolveSafeSandboxPath(turnTempBase, safeFileDir, safeName)

          const expectedSha = meta && isValidSha256Hex(meta.sha256) ? meta.sha256.toLowerCase() : undefined
          if (expectedSha) {
            const cached = await fetchCache.materializeIfValid(expectedSha, localPath)
            if (cached.hit) {
              return {
                fileId,
                scope: effectiveScope,
                ...(effectiveScope === 'external_ref' && extRef
                  ? { readOnly: true as const, refId: extRef.refId }
                  : {}),
                filename: safeName,
                mimeType: meta?.mimeType || inferMimeType(safeName),
                bytes: cached.bytes ?? 0,
                sha256: expectedSha,
                localPath,
                disposableDir: turnTempBase,
                cacheHit: true,
              }
            }
          }

          const dl =
            effectiveScope === 'external_ref' && extRef
              ? await ctx.client.downloadExternalRefFile(
                  args.projectId,
                  extRef.refId,
                  extRef.sourceFileId,
                  expectedSha,
                )
              : effectiveScope === 'project'
                ? await ctx.client.downloadFile(args.projectId, fileId, expectedSha)
                : await ctx.client.downloadSpaceFile(fileId, expectedSha)

          await writeFileAtomicSimple(localPath, dl.bytes)
          await fetchCache.put(dl.sha256, dl.bytes).catch(() => {
            // Cache write failure is non-fatal; local turn copy is already safely written.
          })

          return {
            fileId,
            scope: effectiveScope,
            ...(effectiveScope === 'external_ref' && extRef
              ? { readOnly: true as const, refId: extRef.refId }
              : {}),
            filename: safeName,
            mimeType: dl.contentType || meta?.mimeType || inferMimeType(safeName),
            bytes: dl.bytes.byteLength,
            sha256: dl.sha256,
            localPath,
            disposableDir: turnTempBase,
            cacheHit: false,
          }
        }

        // Single-file backward-compatible mode
        if (args.fileId) {
          return fetchSingle(args.fileId, args.filename)
        }

        // Batch selective mode: deduplicate while preserving order, bounded concurrency = 4, partial failures isolated
        const uniqueIds = Array.from(new Set(args.fileIds!))
        type BatchOutcome =
          | { ok: true; file: FetchedLocalFile }
          | { ok: false; error: { fileId: string; scope: typeof args.scope; error: string } }

        const outcomes = await runWithBoundedConcurrency<string, BatchOutcome>(
          uniqueIds,
          FETCH_BATCH_CONCURRENCY,
          async (fileId) => {
            try {
              const file = await fetchSingle(fileId)
              return { ok: true, file }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err)
              return {
                ok: false,
                error: { fileId, scope: args.scope, error: message },
              }
            }
          },
        )

        const files: FetchedLocalFile[] = []
        const errors: Array<{ fileId: string; scope: typeof args.scope; error: string }> = []
        for (const outcome of outcomes) {
          if (outcome.ok) {
            files.push(outcome.file)
          } else {
            errors.push(outcome.error)
          }
        }

        return {
          projectId: args.projectId,
          scope: args.scope,
          requestedCount: uniqueIds.length,
          fetchedCount: files.length,
          failedCount: errors.length,
          cacheHits: files.filter((f) => f.cacheHit).length,
          disposableDir: turnTempBase,
          files,
          errors,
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
      'Send a proactive text message or workflow milestone update into the customer project timeline. Pass optional downloadLinks (fileId + optional label/exportFormat) to attach crisp direct download links for project or shared files directly in chat.',
      z.object({
        projectId: z.string().min(1),
        kind: z.enum(['text', 'milestone']).default('text'),
        body: z.string().min(1).optional(),
        format: z.enum(['plain', 'markdown']).default('markdown'),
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

    defineTool(
      'container_publish_deliverables',
      'Publish versioned deliverables as an atomic deliverable_bundle card (with optional verification matrix and atomic credit hold settlement). Accepts either existing Cloud Space fileId(s) written via container_space_write OR localPath(s) to upload in place at clean versionless paths (optional relativePath/path subfolder; version is recorded as metadata while platform version history preserves prior revisions automatically). Automatically runs the project Document CI pre-publish gate when `.docci.json` is configured in the project sandbox (blocking on error findings unless an explicit audited `bypassCiReason` is supplied; warnings pass with structured report; zero-overhead no-op when no CI config exists).',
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
                relativePath: z.string().min(1).max(256).optional(),
                path: z.string().min(1).max(256).optional(),
                filename: z.string().min(1).optional(),
                mimeType: z.string().min(1).optional(),
                role: z.string().optional(),
                description: z.string().optional(),
                artifactKind: ArtifactKindSchema.optional(),
                artifactTitle: z.string().trim().min(1).max(200).optional(),
                artifactSummary: z.string().trim().max(500).optional(),
                includeInPack: z.boolean().optional(),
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
        bypassCiReason: z.string().trim().min(1).max(500).optional(),
        ciConfigPath: z.string().trim().min(1).max(512).optional(),
      }),
      async (args) => {
        // Layer 4 Pre-Publish Document CI Gate (fast deterministic no-op when no `.docci.json` exists)
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        const loadedCi = args.ciConfigPath
          ? await loadDocCiConfig(sandboxDir, args.ciConfigPath)
          : await loadDocCiConfig(sandboxDir).catch(() => null)

        let docCiReport: Awaited<ReturnType<typeof runSandboxDocCi>> | null = null
        if (loadedCi && loadedCi.prePublishGateEnabled && loadedCi.effectiveRules.length > 0) {
          const sandboxRoot = path.resolve(sandboxDir)
          const sandboxPaths = new Set<string>(loadedCi.config.targets ?? [])
          const externalTargets: ExternalCiTextTarget[] = []
          const textExts = new Set(['.md', '.markdown', '.txt'])

          for (const item of args.files) {
            if (!item.localPath) continue
            const resolvedLocal = path.resolve(item.localPath)
            const ext = path.extname(item.filename ?? resolvedLocal).toLowerCase()
            if (!textExts.has(ext)) continue
            const relFromSandbox = path.relative(sandboxRoot, resolvedLocal)
            const isInsideSandbox =
              relFromSandbox.length > 0 &&
              !relFromSandbox.startsWith('..') &&
              !path.isAbsolute(relFromSandbox)
            if (isInsideSandbox) {
              sandboxPaths.add(relFromSandbox.replace(/\\/g, '/'))
            } else {
              const content = await readFile(resolvedLocal, 'utf8')
              const label = (
                item.relativePath ??
                item.path ??
                item.filename ??
                path.basename(resolvedLocal)
              ).replace(/\\/g, '/')
              externalTargets.push({ label, content })
            }
          }

          docCiReport = await runSandboxDocCi({
            sandboxDir: sandboxRoot,
            configPath: loadedCi.configPath,
            paths: [...sandboxPaths],
            externalTargets,
          })

          if (docCiReport.summary.errors > 0 && !args.bypassCiReason) {
            return {
              published: false,
              blockedByDocCi: true,
              status: 'doc_ci_blocked',
              ciReport: docCiReport,
              hint: 'Document CI pre-publish gate blocked delivery due to error findings. Resolve the reported errors or supply an explicit audited bypassCiReason.',
            }
          }
        }

        const uploadedRefs: Array<{
          fileId: string
          role?: string
          description?: string
          artifactKind?: string
          artifactTitle?: string
          artifactSummary?: string
          includeInPack?: boolean
        }> = []

        for (const item of args.files) {
          if (item.fileId) {
            uploadedRefs.push({
              fileId: item.fileId,
              role: item.role,
              description: item.description,
              ...(item.artifactKind ? { artifactKind: item.artifactKind } : {}),
              ...(item.artifactTitle ? { artifactTitle: item.artifactTitle } : {}),
              ...(item.artifactSummary ? { artifactSummary: item.artifactSummary } : {}),
              ...(item.includeInPack !== undefined ? { includeInPack: item.includeInPack } : {}),
            })
            continue
          }
          const resolvedLocal = path.resolve(item.localPath!)
          const data = await readFile(resolvedLocal)
          const explicitPath = item.relativePath ?? item.path
          const rawDefaultName = item.filename ?? path.basename(resolvedLocal)
          let remotePath: string
          let filename: string
          if (explicitPath !== undefined) {
            const sanitized = sanitizeDeliverableRelativePath(explicitPath, rawDefaultName)
            remotePath = SafeRelativePathSchema.parse(sanitized.remotePath)
            filename =
              item.filename !== undefined
                ? sanitizeDeliverableFilename(item.filename)
                : sanitized.filename
            const normalizedInput = explicitPath.trim().replace(/\\/g, '/')
            if (remotePath !== normalizedInput) {
              process.stderr.write(
                `[agent-bridge:publish] normalized relativePath ${JSON.stringify(explicitPath)} -> ${JSON.stringify(remotePath)}\n`,
              )
            }
          } else {
            filename = sanitizeDeliverableFilename(rawDefaultName)
            remotePath = SafeRelativePathSchema.parse(filename)
          }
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
            ...(item.artifactKind ? { artifactKind: item.artifactKind } : {}),
            ...(item.artifactTitle ? { artifactTitle: item.artifactTitle } : {}),
            ...(item.artifactSummary ? { artifactSummary: item.artifactSummary } : {}),
            ...(item.includeInPack !== undefined ? { includeInPack: item.includeInPack } : {}),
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
        const published = await ctx.client.publishDeliverables(args.projectId, sanitizedDeliverables)
        if (!docCiReport) {
          return published
        }
        const cleanBypassReason = args.bypassCiReason
          ? sanitizeEdgeText(args.bypassCiReason, { maxChars: 500 }) || args.bypassCiReason
          : undefined
        return {
          ...published,
          docCiGate: {
            status:
              docCiReport.summary.errors > 0
                ? ('bypassed' as const)
                : docCiReport.summary.warnings > 0
                  ? ('passed_with_warnings' as const)
                  : ('passed' as const),
            ...(cleanBypassReason ? { bypassCiReason: cleanBypassReason } : {}),
            report: docCiReport,
          },
        }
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
        modelTier: z
          .enum(['fast', 'heavy'])
          .optional()
          .describe(
            'Optional Agent-chosen model tier: "fast" for mechanical sub-tasks (file parsing, Excel/table diffing, format/placeholder checks, coarse sketches); "heavy" (or omitted) for core architecture, complex reasoning, and final drafting.',
          ),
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

        // Dual-Pool Pre-Flight Concurrency & Frontdesk Reserve Gate:
        // acquire atomic worker soft-lease BEFORE writing any dispatch/wave file on disk!
        if (typeof ctx.client.acquireWorkerLease === 'function') {
          const lease = await ctx.client.acquireWorkerLease(args.projectId, {
            dispatchId,
            lane: 'worker',
            specialistRole: args.specialistRole,
            taskType: args.taskType,
            ...(waveId ? { waveId } : {}),
          })
          if (!lease.admitted) {
            const lq = lease.laneQuota
            return {
              queued: false,
              status: 'frontdesk_reserve_protected',
              workerQuotaState: lease.workerQuotaState,
              reason: lease.reason,
              totalBalanceCredits:
                lq?.totalBalanceCredits ?? lease.decision?.totalBalanceCredits ?? 0,
              protectedFrontdeskFloor:
                lq?.protectedFloorCredits ?? lease.decision?.protectedFrontdeskFloor ?? 0,
              workerSpendableCredits:
                lq?.workerSpendableCredits ?? lease.decision?.laneSpendableCredits ?? 0,
              doNotRetry: true,
              frontdeskGuidance:
                "Specialist background drafting is paused to protect your Frontdesk dialogue floor. Do NOT retry container_dispatch_specialist and do NOT ghostwrite lengthy full deliverables in the foreground. Answer the customer's questions warmly and let them know replenishment immediately resumes background generation.",
              recommendedCustomerMessage:
                lease.recommendedCustomerMessage ??
                DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected,
            }
          }
        }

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
          ...(args.modelTier ? { modelTier: args.modelTier } : {}),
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
          ...(args.modelTier ? { modelTier: args.modelTier } : {}),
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

    ...createCanvasFeedbackTools(ctx),
    ...createSignalTools(ctx),
    ...createArtifactTools(ctx),
    ...createMeshTools(ctx),
    ...createOfficeVerifyTools(ctx),
    ...createPulseTools(ctx),
    ...createImTools(ctx),
    ...createPersonaTools(ctx),
    ...createDocQualityTools(ctx),
  ]
}

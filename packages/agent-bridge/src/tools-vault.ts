// Layer 1 Personal Vault MCP Tools:
//   - `container_vault_search`: Ranked retrieval across Cloud Spaces (`shared_customer`,
//     `shared_studio`, `vault`, `project`) and local `vault-links.json` with optional bounded snippets.
//   - `container_vault_link`: Atomic read-only Vault citation binding (`vault-links.json`) with
//     sandbox-confined local snapshot download & SHA-256 verification.
// Zero third-party dependencies beyond `zod` and Node 24 built-ins.
import path from 'node:path'
import { z } from 'zod'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'
import {
  VAULT_LINKS_FILENAME,
  VaultAuthoritySchema,
  type VaultLinkEntry,
} from './doc-engineering-types.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import {
  VAULT_LINK_ID_RE,
  formatVaultSourceLabel,
  hashExistingSandboxFile,
  inferSafeExtension,
  isDifferentVaultSource,
  mapToolScopeToManifestScope,
  readVaultLinksManifest,
  resolveVaultSandboxPath,
  slugifyVaultLinkId,
  upsertVaultLinkEntry,
  writeVaultSnapshotAtomic,
} from './vault-links.ts'
import { VAULT_ASSET_CATEGORIES } from './vault-assets.ts'
import { executeVaultSearch, type VaultSearchScope } from './vault-search.ts'

export * from './vault-assets.ts'
export { executeVaultSearch, type VaultSearchParams, type VaultSearchScope } from './vault-search.ts'

export const VaultSearchScopeSchema = z.enum([
  'shared_customer',
  'shared_studio',
  'vault',
  'project',
])

export const VaultAssetCategorySchema = z.enum(VAULT_ASSET_CATEGORIES)

export const ContainerVaultSearchInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  query: z.string().trim().max(256).optional(),
  scopes: z.array(VaultSearchScopeSchema).min(1).max(4).optional(),
  extensions: z.array(z.string().trim().min(1).max(32)).max(50).optional(),
  authority: z.array(VaultAuthoritySchema).min(1).max(3).optional(),
  assetCategories: z.array(VaultAssetCategorySchema).min(1).max(4).optional(),
  includeSnippets: z.boolean().default(false),
  maxResults: z.number().int().min(1).max(50).default(15),
  vaultLinksPath: z.string().trim().min(1).max(512).optional(),
})
export type ContainerVaultSearchInput = z.input<typeof ContainerVaultSearchInputSchema>

export const ContainerVaultLinkInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    id: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(240).optional(),
    vaultScope: VaultSearchScopeSchema.optional(),
    vaultFileId: z.string().trim().min(1).max(128).optional(),
    sourcePath: z.string().trim().min(1).max(512).optional(),
    version: z.string().trim().min(1).max(64).optional(),
    authority: VaultAuthoritySchema.default('reference_only'),
    excerpt: z.string().trim().max(2000).optional(),
    vaultLinksPath: z.string().trim().min(1).max(512).default(VAULT_LINKS_FILENAME),
    snapshotDir: z.string().trim().min(1).max(256).default('refs'),
    fetchSnapshot: z.boolean().default(true),
    forceOverwrite: z.boolean().default(false),
  })
  .refine((v) => Boolean(v.vaultFileId || v.sourcePath || v.title), {
    message: 'At least one of vaultFileId, sourcePath, or title must be provided',
  })
export type ContainerVaultLinkInput = z.input<typeof ContainerVaultLinkInputSchema>

export interface VaultToolContext {
  client: AgentBridgeClient
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface VaultToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

async function downloadVaultBytes(
  client: AgentBridgeClient,
  projectId: string,
  vaultFileId: string,
  scope?: VaultSearchScope,
): Promise<{ bytes: Uint8Array; sha256: string; contentType: string }> {
  if (scope === 'project') {
    return client.downloadFile(projectId, vaultFileId)
  }
  if (scope === 'shared_customer' || scope === 'shared_studio') {
    return client.downloadSpaceFile(vaultFileId)
  }
  try {
    return await client.downloadSpaceFile(vaultFileId)
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return client.downloadFile(projectId, vaultFileId)
    }
    throw err
  }
}

export function createVaultTools(ctx: VaultToolContext): VaultToolDefinition[] {
  const rawStrict = process.env.AR_WATCH_STRICT_ISOLATION?.trim().toLowerCase()
  const envStrict =
    rawStrict === '1' || rawStrict === 'true' || rawStrict === 'yes' || rawStrict === 'on'
  const sandboxOpts = {
    isolationProfileId: ctx.isolationProfileId ?? (process.env.AR_WATCH_ISOLATION_PROFILE || null),
    strictIsolation: ctx.strictIsolation ?? envStrict,
  }

  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): VaultToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: z.toJSONSchema(inputSchema, { target: 'draft-2020-12' }) as Record<string, unknown>,
    execute: async (rawArgs: unknown) => handler(inputSchema.parse(rawArgs ?? {})),
  })

  return [
    defineTool(
      'container_vault_search',
      'Layer 1 Personal Vault retrieval: search accessible Cloud Space files (shared_customer, shared_studio, vault, project) and local vault-links.json entries with metadata scoring and optional bounded content snippets (<=128 KB, top 8 reads). Returns compact ranked results without dumping entire files.',
      ContainerVaultSearchInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return executeVaultSearch({
          client: ctx.client,
          projectId: args.projectId,
          sandboxDir,
          query: args.query,
          scopes: args.scopes,
          extensions: args.extensions,
          authority: args.authority,
          assetCategories: args.assetCategories,
          includeSnippets: args.includeSnippets,
          maxResults: args.maxResults,
          vaultLinksPath: args.vaultLinksPath,
        })
      },
    ),

    defineTool(
      'container_vault_link',
      'Layer 1 Personal Vault atomic read-only linking: bind a Cloud Space or local reference into `<sandboxDir>/vault-links.json` (producing `ref://vault/<id>` compatible with `container_doc_assemble` and `container_doc_ci_run`). Downloads an immutable local snapshot into `<sandboxDir>/<snapshotDir>/` with exact SHA-256 verification and strict sandbox confinement.',
      ContainerVaultLinkInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        await resolveVaultSandboxPath(sandboxDir, args.vaultLinksPath)
        const { cleanRel: cleanSnapshotDir } = await resolveVaultSandboxPath(
          sandboxDir,
          args.snapshotDir,
        )

        let resolvedFilename = args.sourcePath
          ? path.posix.basename(args.sourcePath.replace(/\\/g, '/'))
          : undefined
        let resolvedSpacePath = args.sourcePath
        let resolvedScope = args.vaultScope

        if (args.vaultFileId && (!resolvedFilename || !resolvedScope)) {
          try {
            const spaces = await ctx.client.getProjectSpaces(args.projectId)
            const cust = spaces.sharedCustomer?.find((f) => f.id === args.vaultFileId)
            const studio = spaces.sharedStudio?.find((f) => f.id === args.vaultFileId)
            const proj = spaces.projectFiles?.find((f) => f.id === args.vaultFileId)
            const hit = cust ?? studio ?? proj
            if (hit) {
              resolvedFilename = resolvedFilename ?? hit.filename
              resolvedSpacePath = resolvedSpacePath ?? hit.path
              resolvedScope =
                resolvedScope ??
                (cust ? 'shared_customer' : studio ? 'shared_studio' : 'project')
            }
          } catch {
            // Non-fatal: proceed with explicit arguments
          }
        }

        const id = args.id
          ? args.id.trim()
          : slugifyVaultLinkId(args.title ?? resolvedFilename ?? args.sourcePath ?? args.vaultFileId!)
        if (!VAULT_LINK_ID_RE.test(id)) {
          throw new Error(`Invalid vault link id "${id}": must match /^[A-Za-z0-9._-]+$/`)
        }

        const normalizedVaultPath = resolvedSpacePath
          ? resolvedSpacePath.replace(/\\/g, '/').replace(/^\/+/, '')
          : undefined

        // Pre-check collision BEFORE downloading/writing local snapshot so existing snapshot bytes are never clobbered
        if (!args.forceOverwrite) {
          const current = await readVaultLinksManifest(sandboxDir, args.vaultLinksPath)
          const existing = current.manifest.links.find((item) => item.id === id)
          const incomingProbe = {
            ...(args.vaultFileId ? { vaultFileId: args.vaultFileId } : {}),
            ...(normalizedVaultPath ? { vaultPath: normalizedVaultPath } : {}),
          }
          if (existing && isDifferentVaultSource(existing, incomingProbe)) {
            throw new Error(
              `Refusing to overwrite existing vault link "${id}" pointing to a different source (${formatVaultSourceLabel(existing)} vs ${formatVaultSourceLabel(incomingProbe)}). Pass forceOverwrite: true or choose a distinct id.`,
            )
          }
        }

        const title = args.title ?? resolvedFilename ?? args.sourcePath ?? id
        let localSnapshotPath: string | undefined
        let sha256: string | undefined

        if (args.vaultFileId && args.fetchSnapshot !== false) {
          const downloaded = await downloadVaultBytes(
            ctx.client,
            args.projectId,
            args.vaultFileId,
            resolvedScope,
          )
          const ext = inferSafeExtension(resolvedFilename ?? resolvedSpacePath, downloaded.contentType)
          const targetRel = path.posix.join(cleanSnapshotDir, `${id}${ext}`)
          const written = await writeVaultSnapshotAtomic(sandboxDir, targetRel, downloaded.bytes)
          localSnapshotPath = written.localSnapshotPath
          sha256 = written.sha256
        } else if (args.sourcePath) {
          const existing = await hashExistingSandboxFile(sandboxDir, args.sourcePath)
          if (existing) {
            localSnapshotPath = existing.localSnapshotPath
            sha256 = existing.sha256
          }
        }

        const entry: VaultLinkEntry = {
          id,
          title,
          vaultScope: mapToolScopeToManifestScope(resolvedScope),
          ...(args.vaultFileId ? { vaultFileId: args.vaultFileId } : {}),
          ...(normalizedVaultPath ? { vaultPath: normalizedVaultPath } : {}),
          ...(args.version ? { version: args.version } : {}),
          authority: args.authority,
          readOnly: true,
          ...(sha256 ? { sha256 } : {}),
          ...(localSnapshotPath ? { localSnapshotPath } : {}),
          ...(args.excerpt ? { excerpt: args.excerpt } : {}),
        }

        const upserted = await upsertVaultLinkEntry(sandboxDir, entry, args.vaultLinksPath, {
          forceOverwrite: args.forceOverwrite,
        })
        const warnings: string[] = []
        if (entry.authority === 'internal_draft') {
          warnings.push(
            `Vault reference "${id}" has authority="internal_draft"; citing it in formal deliverables will trigger forbidDraftCitation warnings/errors in container_doc_assemble and container_doc_ci_run (vault_ref_integrity).`,
          )
        }

        return {
          linked: true,
          id,
          citationUri: `ref://vault/${id}`,
          vaultLinksPath: upserted.vaultLinksPath,
          localSnapshotPath: localSnapshotPath ?? null,
          sha256: sha256 ?? null,
          authority: entry.authority,
          readOnly: true as const,
          warnings,
        }
      },
    ),
  ]
}

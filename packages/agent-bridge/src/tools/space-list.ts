// Cloud-First Space listing tool (`container_space_list`) with large-catalog summary intelligence,
// multi-scope filtering (project, shared_customer, shared_studio, read-only external_ref), and pagination.
import { z } from 'zod'
import type {
  BridgeExternalRefFileDescriptor,
  DirectoryIndex,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import type { BridgeToolDefinition, BridgeToolRuntime } from './shared.ts'
import {
  buildSpaceListSummary,
  filenameMatchesExtensions,
  normalizeExtensionFilter,
  type AnySpaceEntry,
  type ExternalRefSpaceEntry,
  type ProjectSpaceEntry,
  type SharedCustomerSpaceEntry,
  type SharedStudioSpaceEntry,
} from './space-list-summary.ts'

export function createSpaceListTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, defineTool } = rt

  return [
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
        const matchesQuery = (entry: {
          filename: string
          path: string
          folder: string
          area?: string
        }): boolean => {
          if (!queryFilter) return true
          if (entry.filename.toLowerCase().includes(queryFilter)) return true
          if (entry.path.replace(/\\/g, '/').toLowerCase().includes(queryFilter)) return true
          if (entry.folder.toLowerCase().includes(queryFilter)) return true
          if (
            entry.area &&
            `${entry.area}/${entry.path.replace(/\\/g, '/')}`.toLowerCase().includes(queryFilter)
          ) {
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

        const allMatched: AnySpaceEntry[] = [
          ...filteredProject,
          ...filteredSharedCustomer,
          ...filteredSharedStudio,
          ...filteredExternalRefs,
        ]

        if (args.summaryOnly) {
          const isUnfilteredProjectSummary =
            (args.scope === 'all' || args.scope === 'project') &&
            !args.area &&
            !args.folder &&
            !args.query &&
            normalizedExts.length === 0
          return buildSpaceListSummary({
            projectId: args.projectId,
            allMatched,
            hasExternalRefs: filteredExternalRefs.length > 0,
            isUnfilteredProjectSummary,
            includeDirectoryIndexDetail: args.includeDirectoryIndexDetail,
            rawDirectoryIndex,
          })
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
  ]
}

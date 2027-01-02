// Selective local binary fetch tool (`container_space_fetch_local`) backed by a bounded
// content-addressed SHA-256 disk cache and bounded batch concurrency.
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { BridgeExternalRefFileDescriptor } from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import {
  FetchDiskCache,
  isValidSha256Hex,
  renameFileWithRetry,
  resolveFetchCacheConfig,
} from '../fetch-cache.ts'
import { resolveSafeSandboxPath, sanitizeSegment } from '../path-safety.ts'
import {
  inferMimeType,
  type BridgeToolContext,
  type BridgeToolDefinition,
  type BridgeToolRuntime,
} from './shared.ts'

const FETCH_BATCH_CONCURRENCY = 4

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

export function createSpaceFetchLocalTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, defineTool } = rt

  return [
    defineTool(
      'container_space_fetch_local',
      'Selective local fetch for binary documents (DOCX, XLSX, PDF, images, media): supports single fileId OR batch fileIds (1–25 files fetched concurrently at concurrency 4), including read-only external_ref mounts and verified same-tenant sibling deliverables/ attachments referenced in `<agent_mesh_message>` (explicit `scope="mesh_attachment"` / `deliveryId` or auto-detected on miss, auto-mounting read-only `project_external_refs`), backed by a bounded content-addressed SHA-256 disk cache deduplicated across projects and copied safely into the disposable per-turn temp folder. Prefer container_space_read for text/Markdown/JSON/CSV.',
      z
        .object({
          projectId: z.string().min(1),
          fileId: z.string().min(1).optional(),
          fileIds: z.array(z.string().min(1)).min(1).max(25).optional(),
          scope: z
            .enum(['project', 'shared_customer', 'shared_studio', 'external_ref', 'mesh_attachment'])
            .default('project'),
          deliveryId: z.string().trim().min(1).max(128).optional(),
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
          if (args.scope !== 'mesh_attachment') {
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
          scope: 'project' | 'shared_customer' | 'shared_studio' | 'external_ref' | 'mesh_attachment'
          readOnly?: true
          refId?: string
          sourceProjectId?: string
          deliveryId?: string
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
          let effectiveScope:
            | 'project'
            | 'shared_customer'
            | 'shared_studio'
            | 'external_ref'
            | 'mesh_attachment' = args.deliveryId && args.scope === 'project' ? 'mesh_attachment' : args.scope
          let extRef: BridgeExternalRefFileDescriptor | undefined

          if (effectiveScope === 'external_ref') {
            extRef = externalRefByFileId.get(fileId)
            if (!extRef) {
              throw new BridgeHttpError(
                404,
                'external_ref_not_found',
                `Mounted external reference file not found in project ${args.projectId}: ${fileId}`,
              )
            }
          } else if (
            effectiveScope === 'project' &&
            !metaById.has(fileId) &&
            externalRefByFileId.has(fileId)
          ) {
            effectiveScope = 'external_ref'
            extRef = externalRefByFileId.get(fileId)
          }

          const meta =
            effectiveScope === 'external_ref' && extRef
              ? { filename: extRef.filename, sha256: extRef.sha256, mimeType: extRef.mimeType }
              : effectiveScope === 'mesh_attachment'
                ? undefined
                : metaById.get(fileId)
          const rawSafeFileDir = sanitizeSegment(fileId)
          const safeFileDir = rawSafeFileDir.startsWith('..')
            ? rawSafeFileDir.replace(/^\.+/, '_')
            : rawSafeFileDir
          const buildLocalPath = (name: string) => {
            const rawSafeName = sanitizeSegment(name)
            const safeName = rawSafeName.startsWith('..')
              ? rawSafeName.replace(/^\.+/, '_')
              : rawSafeName
            return {
              safeName,
              localPath: resolveSafeSandboxPath(turnTempBase, safeFileDir, safeName),
            }
          }

          const initialTarget = buildLocalPath(overrideFilename || meta?.filename || `${fileId}.bin`)

          const expectedSha =
            meta && isValidSha256Hex(meta.sha256) ? meta.sha256.toLowerCase() : undefined
          if (expectedSha) {
            const cached = await fetchCache.materializeIfValid(expectedSha, initialTarget.localPath)
            if (cached.hit) {
              return {
                fileId,
                scope: effectiveScope,
                ...(effectiveScope === 'external_ref' && extRef
                  ? { readOnly: true as const, refId: extRef.refId }
                  : {}),
                filename: initialTarget.safeName,
                mimeType: meta?.mimeType || inferMimeType(initialTarget.safeName),
                bytes: cached.bytes ?? 0,
                sha256: expectedSha,
                localPath: initialTarget.localPath,
                disposableDir: turnTempBase,
                cacheHit: true,
              }
            }
          }

          let meshMeta: {
            refId: string | null
            sourceProjectId: string | null
            deliveryId: string | null
            filename: string | null
          } | null = null

          let dl: { bytes: Uint8Array; sha256: string; contentType: string }
          if (effectiveScope === 'mesh_attachment') {
            const meshDl = await ctx.client.downloadMeshAttachmentFile(args.projectId, fileId, {
              deliveryId: args.deliveryId,
              expectedSha256: expectedSha,
            })
            dl = meshDl
            meshMeta = meshDl
          } else if (effectiveScope === 'external_ref' && extRef) {
            dl = await ctx.client.downloadExternalRefFile(
              args.projectId,
              extRef.refId,
              extRef.sourceFileId,
              expectedSha,
            )
          } else if (effectiveScope === 'project') {
            try {
              dl = await ctx.client.downloadFile(args.projectId, fileId, expectedSha)
            } catch (err) {
              if (
                err instanceof BridgeHttpError &&
                err.status === 404 &&
                !metaById.has(fileId) &&
                typeof ctx.client.downloadMeshAttachmentFile === 'function'
              ) {
                const meshDl = await ctx.client.downloadMeshAttachmentFile(args.projectId, fileId, {
                  deliveryId: args.deliveryId,
                })
                dl = meshDl
                meshMeta = meshDl
                effectiveScope = 'external_ref'
              } else {
                throw err
              }
            }
          } else {
            dl = await ctx.client.downloadSpaceFile(fileId, expectedSha)
          }

          const finalTarget =
            meshMeta?.filename && !overrideFilename
              ? buildLocalPath(meshMeta.filename)
              : initialTarget

          await writeFileAtomicSimple(finalTarget.localPath, dl.bytes)
          await fetchCache.put(dl.sha256, dl.bytes).catch(() => {
            // Cache write failure is non-fatal; local turn copy is already safely written.
          })

          return {
            fileId,
            scope: effectiveScope,
            ...(effectiveScope === 'external_ref' && extRef
              ? { readOnly: true as const, refId: extRef.refId }
              : meshMeta
                ? {
                    readOnly: true as const,
                    ...(meshMeta.refId ? { refId: meshMeta.refId } : {}),
                    ...(meshMeta.sourceProjectId ? { sourceProjectId: meshMeta.sourceProjectId } : {}),
                    ...(meshMeta.deliveryId ? { deliveryId: meshMeta.deliveryId } : {}),
                  }
                : {}),
            filename: finalTarget.safeName,
            mimeType: dl.contentType || meta?.mimeType || inferMimeType(finalTarget.safeName),
            bytes: dl.bytes.byteLength,
            sha256: dl.sha256,
            localPath: finalTarget.localPath,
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
  ]
}

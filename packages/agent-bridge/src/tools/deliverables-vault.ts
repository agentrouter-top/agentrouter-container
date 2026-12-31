// Deliverable publishing (with Document CI pre-publish gate) and Vault proposal tools:
// `container_publish_deliverables`, `container_propose_vault`.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  ArtifactKindSchema,
  CardContributorSchema,
  DeliverableMatrixSchema,
  DeliverableVersionModeSchema,
  SafeRelativePathSchema,
  VaultProposalItemSchema,
} from '@agentrouter-top/container-protocol'
import { loadDocCiConfig, runSandboxDocCi, type ExternalCiTextTarget } from '../doc-ci.ts'
import { sanitizeEdgeText, sanitizePublishDeliverablesInput } from '../edge-filter.ts'
import {
  sanitizeDeliverableFilename,
  sanitizeDeliverableRelativePath,
} from '../path-safety.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import {
  inferMimeType,
  type BridgeToolDefinition,
  type BridgeToolRuntime,
} from './shared.ts'

export function createDeliverablesVaultTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, sandboxOpts, getProfileAndBudget, defineTool } = rt

  return [
    defineTool(
      'container_publish_deliverables',
      'Publish versioned deliverables as an atomic deliverable_bundle card (with optional verification matrix and atomic credit hold settlement). Accepts either existing Cloud Space fileId(s) written via container_space_write OR localPath(s) to upload in place at clean versionless paths (optional relativePath/path subfolder; version is recorded as metadata while platform version history preserves prior revisions automatically). Automatically runs the project Document CI pre-publish gate when `.docci.json` is configured in the project sandbox (blocking on error findings unless an explicit audited `bypassCiReason` is supplied; warnings pass with structured report; zero-overhead no-op when no CI config exists).',
      z.object({
        projectId: z.string().min(1),
        version: z.string().min(1),
        versionMode: DeliverableVersionModeSchema.default('release'),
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
            versionMode: args.versionMode ?? 'release',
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
  ]
}

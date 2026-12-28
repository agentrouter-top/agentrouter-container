// Plain-file `AGENTS.md` loader & idempotent managed-block writer for `cloud_mcp` workspaces.
// Contains ZERO hardcoded Markdown prose essays: reads `AGENTS.md` directly from the active
// workspace pack (`AR_WORKSPACE_PACK_DIR` or `packages/agent-bridge/workspace-pack/`, plus
// optional `recipes/<recipeId>/AGENTS.md` overlay) so live edits take effect on the very next turn.
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BridgeAgentProfileResponse,
  ContainerDefinition,
} from '@agentrouter-top/container-protocol'
import {
  DEFAULT_WORKSPACE_PACK_DIR,
  resolveRecipePackSubdir,
  resolveWorkspacePackDir,
  withPathLock,
  writeTextFileAtomicIfChanged,
} from './workspace-pack.ts'

export const CLOUD_WORKSPACE_AGENTS_MD_FILENAME = 'AGENTS.md'
export const CLOUD_WORKSPACE_AGENTS_START_MARKER =
  '<!-- agent-bridge:managed-workspace-guide:start -->'
export const CLOUD_WORKSPACE_AGENTS_END_MARKER =
  '<!-- agent-bridge:managed-workspace-guide:end -->'

export interface EnsureCloudWorkspaceAgentsMdOptions {
  sandboxDir: string
  projectId: string
  projectTitle?: string | null
  container?: Pick<ContainerDefinition, 'id' | 'name' | 'version' | 'branding'> | null
  agentProfile?: Pick<BridgeAgentProfileResponse, 'recipe' | 'coordinatorLabel'> | null
  packDir?: string | null
}

export interface EnsureCloudWorkspaceAgentsMdResult {
  filePath: string
  created: boolean
  written: boolean
  preservedCustomContent: boolean
}

function sanitizeInlineMeta(raw: string | null | undefined, maxLen = 160): string | null {
  if (!raw) return null
  const cleaned = raw
    .replace(/<!--|-->/g, '')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function readPlainGuideFromDisk(packDir: string, recipeId: string | null): string {
  const primaryPath = path.join(packDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
  const fallbackPath = path.join(DEFAULT_WORKSPACE_PACK_DIR, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
  const basePath = existsSync(primaryPath) ? primaryPath : fallbackPath
  const sections: string[] = [readFileSync(basePath, 'utf8').replace(/\r\n/g, '\n').trim()]

  const recipeDirs = [
    resolveRecipePackSubdir(packDir, recipeId),
    packDir !== DEFAULT_WORKSPACE_PACK_DIR
      ? resolveRecipePackSubdir(DEFAULT_WORKSPACE_PACK_DIR, recipeId)
      : null,
  ]
  const loadedRecipePaths = new Set<string>()
  for (const rDir of recipeDirs) {
    if (!rDir) continue
    const recipeAgentsPath = path.join(rDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
    if (!existsSync(recipeAgentsPath) || loadedRecipePaths.has(recipeAgentsPath)) continue
    loadedRecipePaths.add(recipeAgentsPath)
    const overlay = readFileSync(recipeAgentsPath, 'utf8').replace(/\r\n/g, '\n').trim()
    if (overlay) sections.push(overlay)
    break
  }

  return sections.filter(Boolean).join('\n\n')
}

/**
 * Render a managed `AGENTS.md` block from an explicit Markdown rule body (used by both the plain
 * local `workspace-pack` loader and the cloud `asset-lock-sync` projector) with deterministic headers.
 */
export function renderManagedAgentsMdBlock(
  options: Omit<EnsureCloudWorkspaceAgentsMdOptions, 'sandboxDir'>,
  rawGuideBody: string,
): string {
  const workspaceName =
    sanitizeInlineMeta(options.container?.branding?.title) ??
    sanitizeInlineMeta(options.container?.name) ??
    'Business Container'
  const recipeId =
    sanitizeInlineMeta(options.agentProfile?.recipe) ??
    sanitizeInlineMeta(options.container?.id)
  const partnerRole =
    sanitizeInlineMeta(options.agentProfile?.coordinatorLabel) ?? '资深项目主顾问'
  const safeProjectId = sanitizeInlineMeta(options.projectId, 128) ?? options.projectId
  const safeTitle = sanitizeInlineMeta(options.projectTitle, 200)

  const guideBody = rawGuideBody
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/\{\{workspaceName\}\}/g, workspaceName)
    .replace(/\{\{projectId\}\}/g, safeProjectId)
    .replace(/\{\{partnerRole\}\}/g, partnerRole)

  const headerLines: string[] = [
    CLOUD_WORKSPACE_AGENTS_START_MARKER,
    `# ${workspaceName} — Workspace Guide`,
    '',
    `- **Project ID**: \`${safeProjectId}\``,
  ]
  if (safeTitle) headerLines.push(`- **Project**: ${safeTitle}`)
  if (recipeId) headerLines.push(`- **Recipe**: \`${recipeId}\``)
  headerLines.push(`- **Chief Partner Role**: ${partnerRole}`, '')

  return [...headerLines, guideBody, CLOUD_WORKSPACE_AGENTS_END_MARKER].join('\n')
}

/**
 * Render the managed `AGENTS.md` block by combining a minimal dynamic project header with the
 * plain-file guide loaded directly from `AR_WORKSPACE_PACK_DIR` / `workspace-pack/AGENTS.md`.
 * Deterministic (zero volatile timestamps) so repeated turns stay a strict zero-write no-op.
 */
export function renderCloudWorkspaceAgentsMd(
  options: Omit<EnsureCloudWorkspaceAgentsMdOptions, 'sandboxDir'>,
): string {
  const recipeId =
    sanitizeInlineMeta(options.agentProfile?.recipe) ??
    sanitizeInlineMeta(options.container?.id)
  const packDir = resolveWorkspacePackDir(options.packDir)
  return renderManagedAgentsMdBlock(options, readPlainGuideFromDisk(packDir, recipeId))
}

/**
 * Idempotently merge the managed block with any pre-existing `AGENTS.md` content while
 * preserving custom operator additions outside the managed markers verbatim.
 */
export function mergeCloudWorkspaceAgentsMd(
  existingContent: string | null,
  managedBlock: string,
): { content: string; preservedCustomContent: boolean } {
  if (existingContent === null) {
    return { content: `${managedBlock}\n`, preservedCustomContent: false }
  }

  const startIdx = existingContent.indexOf(CLOUD_WORKSPACE_AGENTS_START_MARKER)
  const endIdx =
    startIdx !== -1
      ? existingContent.indexOf(
          CLOUD_WORKSPACE_AGENTS_END_MARKER,
          startIdx + CLOUD_WORKSPACE_AGENTS_START_MARKER.length,
        )
      : -1

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existingContent.slice(0, startIdx)
    const after = existingContent.slice(endIdx + CLOUD_WORKSPACE_AGENTS_END_MARKER.length)
    const preservedCustomContent = before.trim().length > 0 || after.trim().length > 0
    const merged = `${before}${managedBlock}${after}`
    return {
      content: merged.endsWith('\n') ? merged : `${merged}\n`,
      preservedCustomContent,
    }
  }

  const trimmedExisting = existingContent.trimStart()
  if (!trimmedExisting) {
    return { content: `${managedBlock}\n`, preservedCustomContent: false }
  }
  const normalizedTail = trimmedExisting.endsWith('\n') ? trimmedExisting : `${trimmedExisting}\n`
  return {
    content: `${managedBlock}\n\n${normalizedTail}`,
    preservedCustomContent: true,
  }
}

/**
 * Create or update `<sandboxDir>/AGENTS.md` atomically and idempotently from plain workspace-pack
 * Markdown files on disk.
 */
export async function ensureCloudWorkspaceAgentsMd(
  options: EnsureCloudWorkspaceAgentsMdOptions,
): Promise<EnsureCloudWorkspaceAgentsMdResult> {
  const filePath = path.join(options.sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
  return withPathLock(filePath, async () => {
    let existingContent: string | null = null
    try {
      existingContent = await readFile(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }

    const managedBlock = renderCloudWorkspaceAgentsMd(options)
    const { content, preservedCustomContent } = mergeCloudWorkspaceAgentsMd(
      existingContent,
      managedBlock,
    )
    const { created, written } = await writeTextFileAtomicIfChanged(filePath, content)
    return { filePath, created, written, preservedCustomContent }
  })
}

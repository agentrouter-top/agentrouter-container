// Managed Cloud-First `AGENTS.md` generator for lightweight `cloud_mcp` project workspaces.
// 100% recipe-agnostic: derives branding/recipe names dynamically from ContainerDefinition / AgentProfile,
// writes idempotently via managed markers so custom operator additions are preserved across turns,
// and ensures zero customer files are pre-synced onto local disk.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BridgeAgentProfileResponse,
  ContainerDefinition,
} from '@agentrouter-top/container-protocol'
import { renameWithRetry } from './state.ts'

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
}

export interface EnsureCloudWorkspaceAgentsMdResult {
  filePath: string
  created: boolean
  written: boolean
  preservedCustomContent: boolean
}

const agentsMdMutexes = new Map<string, Promise<void>>()

async function withAgentsMdLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath)
  const prev = agentsMdMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  agentsMdMutexes.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (agentsMdMutexes.get(key) === chained) {
      agentsMdMutexes.delete(key)
    }
  }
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

/**
 * Render the managed Cloud-First `AGENTS.md` block for a lightweight `cloud_mcp` workspace.
 * Deterministic (no volatile timestamps) so repeated turns stay a zero-write no-op when unchanged.
 */
export function renderCloudWorkspaceAgentsMd(
  options: Omit<EnsureCloudWorkspaceAgentsMdOptions, 'sandboxDir'>,
): string {
  const workspaceName =
    sanitizeInlineMeta(options.container?.branding?.title) ??
    sanitizeInlineMeta(options.container?.name) ??
    'Business Container'
  const recipeId =
    sanitizeInlineMeta(options.agentProfile?.recipe) ??
    sanitizeInlineMeta(options.container?.id)
  const safeProjectId = sanitizeInlineMeta(options.projectId, 128) ?? options.projectId
  const safeTitle = sanitizeInlineMeta(options.projectTitle, 200)

  const lines: string[] = [
    CLOUD_WORKSPACE_AGENTS_START_MARKER,
    `# ${workspaceName} — Cloud-First Workspace Guide`,
    '',
    '> Managed by `@agentrouter-top/agent-bridge` (`cloud_mcp` mode). Add custom operator instructions outside the managed comment markers; they are preserved automatically.',
    '',
    `- **Project ID**: \`${safeProjectId}\``,
  ]
  if (safeTitle) {
    lines.push(`- **Project**: ${safeTitle}`)
  }
  if (recipeId) {
    lines.push(`- **Recipe**: \`${recipeId}\``)
  }

  lines.push(
    '- **Workspace Mode**: `cloud_mcp` (lightweight local directory — ZERO pre-downloaded customer files)',
    '',
    '## Cloud-First Operating Discipline',
    '',
    '1. **Cloud Space Is Authoritative (Zero Local Pre-Sync)**: All customer and shared files live in Cloud Space (`inputs/`, `working/`, `deliverables/`, `shared_customer`, `shared_studio`). Do **not** expect customer files to be pre-synced on local disk.',
    `2. **Inspect Large Catalogs First (\`summaryOnly: true\`)**: Always start by calling \`container_space_list({ projectId: "${safeProjectId}", summaryOnly: true })\` to inspect the full area, folder, extension, and size landscape — even on 356–2,000+ file enterprise dumps — without flooding context.`,
    '3. **Filter Selectively & Skip Irrelevant Archives**: Narrow down files with `container_space_list({ projectId, query, extensions, folder, limit, offset })`. Ignore irrelevant large binary/deployment archives (`.zip`, `.tar.gz`, installers, raw media, build artifacts) unless explicitly required.',
    '4. **Read Text Directly; Fetch Binaries Selectively on Demand**:',
    '   - Use `container_space_read` (with optional `startLine` / `endLine`) for text, Markdown, CSV, JSON, and source files — zero local download needed.',
    '   - Use `container_space_fetch_local` (supports batch `fileIds` up to 25 files concurrently, backed by a content-addressed local SHA-256 disk cache) **ONLY** for the specific binary documents (`.docx`, `.xlsx`, `.pdf`, images) you actually need to inspect locally.',
    '5. **Write, Propose & Publish Back to Cloud Space**:',
    '   - Build your organized engineering index, analysis notes, and working drafts directly in Cloud `working/` via `container_space_write` and `container_space_patch`.',
    '   - Propose reusable company assets (credentials, certifications, profiles, templates) via `container_propose_vault`.',
    '   - Publish final versioned deliverables via `container_publish_deliverables`.',
    CLOUD_WORKSPACE_AGENTS_END_MARKER,
  )

  return lines.join('\n')
}

/**
 * Idempotently merge the managed block with any pre-existing `AGENTS.md` content while
 * preserving custom operator additions verbatim.
 */
export function mergeCloudWorkspaceAgentsMd(
  existingContent: string | null,
  managedBlock: string,
): { content: string; preservedCustomContent: boolean } {
  if (existingContent === null) {
    return {
      content: `${managedBlock}\n`,
      preservedCustomContent: false,
    }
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

  // Existing custom operator AGENTS.md without managed markers: keep 100% of custom content below the guide.
  const trimmedExisting = existingContent.trimStart()
  if (!trimmedExisting) {
    return {
      content: `${managedBlock}\n`,
      preservedCustomContent: false,
    }
  }
  const normalizedTail = trimmedExisting.endsWith('\n') ? trimmedExisting : `${trimmedExisting}\n`
  return {
    content: `${managedBlock}\n\n${normalizedTail}`,
    preservedCustomContent: true,
  }
}

/**
 * Create or update `<sandboxDir>/AGENTS.md` atomically and idempotently for `cloud_mcp` workspaces.
 */
export async function ensureCloudWorkspaceAgentsMd(
  options: EnsureCloudWorkspaceAgentsMdOptions,
): Promise<EnsureCloudWorkspaceAgentsMdResult> {
  const filePath = path.join(options.sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
  return withAgentsMdLock(filePath, async () => {
    await mkdir(options.sandboxDir, { recursive: true })
    let existingContent: string | null = null
    try {
      existingContent = await readFile(filePath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') throw err
    }

    const managedBlock = renderCloudWorkspaceAgentsMd(options)
    const { content, preservedCustomContent } = mergeCloudWorkspaceAgentsMd(
      existingContent,
      managedBlock,
    )

    if (existingContent === content) {
      return {
        filePath,
        created: false,
        written: false,
        preservedCustomContent,
      }
    }

    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
    await writeFile(tmpPath, content, 'utf8')
    await renameWithRetry(tmpPath, filePath)

    return {
      filePath,
      created: existingContent === null,
      written: true,
      preservedCustomContent,
    }
  })
}

// Route C Layered Memory & Prompt Cache Envelope Helpers.
// Enforces Astra Section 2.1–2.4 cache pyramid:
//   Static Prefix (AGENTS.md + Skills + MCP schemas) -> USER_MEMORY (read-only, <=4 KB)
//   -> Current Desk (SPACE_MEMORY or Main Spaces Index) -> Per-Turn Volatile Events.
// NEVER writes USER_MEMORY or spaces-index into `AGENTS.md` / `workspace-agents-md.ts`!
import type {
  HandoffContextResponse,
  HandoffUserMemory,
  Project,
  SpacesIndexResponse,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import type { PromptSyncResult } from './types.ts'

export const USER_MEMORY_FILENAME = '偏好与规范.md'
export const MAX_USER_MEMORY_PROMPT_BYTES = 4 * 1024 // 4 KB hard Turn Envelope cap
export const MAX_WORKER_SCOPED_PREF_BYTES = 1024 // 1 KB hard cap for explicit task-scoped worker preferences
export const MAX_SPACES_INDEX_PROMPT_ITEMS = 30
export const MAX_SPACES_INDEX_LINES_PER_SPACE = 3

const CANONICAL_USER_MEMORY_LOWER = USER_MEMORY_FILENAME.normalize('NFC').toLowerCase()

export type DefensiveProjectKind = 'main' | 'chat' | 'space'

/**
 * Defensively reads `project.kind` (`'main' | 'chat' | 'space'`) without requiring hard schema
 * coupling across sibling branches. Defaults to `'space'` when omitted.
 */
export function resolveProjectKindDefensive(project: unknown): DefensiveProjectKind {
  if (!project || typeof project !== 'object') return 'space'
  const k = (project as { kind?: unknown }).kind
  if (k === 'main' || k === 'chat' || k === 'space') return k
  return 'space'
}

export function isUserMemoryFilenameOrPath(rawPath: string | null | undefined): boolean {
  if (!rawPath) return false
  const normalized = String(rawPath)
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
    .trim()
  if (!normalized) return false
  const lower = normalized.toLowerCase()
  if (lower === CANONICAL_USER_MEMORY_LOWER) return true
  const base = lower.split('/').pop() ?? ''
  return base === CANONICAL_USER_MEMORY_LOWER
}

export interface PromptUserMemoryInput {
  fileId?: string | null
  path?: string
  content: string
  sha256?: string | null
  bytes?: number
  truncated?: boolean
  updatedAt?: string | null
  readOnly?: true
  status?: 'loaded' | 'updated' | 'cleared'
}

export interface BoundedUserMemoryBlock {
  fileId: string | null
  path: string
  content: string
  sha256: string | null
  bytes: number
  truncated: boolean
  updatedAt: string | null
  readOnly: true
  status: 'loaded' | 'updated' | 'cleared'
}

/**
 * UTF-8 safe byte-bounded truncation (never splits multi-byte codepoints).
 */
export function truncateUtf8PromptBytes(
  rawText: string,
  maxBytes: number = MAX_USER_MEMORY_PROMPT_BYTES,
): { content: string; bytes: number; truncated: boolean } {
  const clean = String(rawText ?? '').replace(/\u0000/g, '').trim()
  const fullBytes = Buffer.byteLength(clean, 'utf8')
  if (fullBytes <= maxBytes) {
    return { content: clean, bytes: fullBytes, truncated: false }
  }
  const suffix = '\n…[truncated]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  let acc = ''
  let usedBytes = 0
  for (const ch of clean) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (usedBytes + chBytes > budget) break
    acc += ch
    usedBytes += chBytes
  }
  const content = `${acc.trimEnd()}${suffix}`
  return { content, bytes: Buffer.byteLength(content, 'utf8'), truncated: true }
}

export function boundUserMemoryForPrompt(
  input: PromptUserMemoryInput,
  maxBytes: number = MAX_USER_MEMORY_PROMPT_BYTES,
): BoundedUserMemoryBlock {
  const status = input.status ?? 'loaded'
  if (status === 'cleared') {
    return {
      fileId: input.fileId ?? null,
      path: input.path || USER_MEMORY_FILENAME,
      content: '',
      sha256: null,
      bytes: 0,
      truncated: false,
      updatedAt: input.updatedAt ?? null,
      readOnly: true,
      status: 'cleared',
    }
  }
  const bounded = truncateUtf8PromptBytes(input.content, maxBytes)
  return {
    fileId: input.fileId ?? null,
    path: input.path || USER_MEMORY_FILENAME,
    content: bounded.content,
    sha256: input.sha256 ?? null,
    bytes: bounded.bytes,
    truncated: Boolean(input.truncated || bounded.truncated),
    updatedAt: input.updatedAt ?? null,
    readOnly: true,
    status,
  }
}

/**
 * Formats read-only `USER_MEMORY` (`偏好与规范.md`) for Frontdesk / Single-lane Turn Envelopes.
 * Positioned AFTER static prefix (`AGENTS.md`/skills/MCP) and BEFORE `SPACE_MEMORY` and turn events.
 */
export function formatUserMemoryPromptSection(
  userMemory: PromptUserMemoryInput | HandoffUserMemory | null | undefined,
): string[] {
  if (!userMemory) return []
  const status = 'status' in userMemory && userMemory.status ? userMemory.status : 'loaded'
  if (status === 'cleared') {
    return [
      '',
      '## User Memory (Read-Only Personal Preferences · 偏好与规范.md)',
      '- Status: `cleared` (readOnly=true) — owner cleared their personal preferences document.',
    ]
  }
  const bounded = boundUserMemoryForPrompt(userMemory, MAX_USER_MEMORY_PROMPT_BYTES)
  if (!bounded.content) return []

  const metaParts: string[] = [
    'readOnly=true',
    `status=${bounded.status}`,
    `bytes=${bounded.bytes}`,
    `truncated=${String(bounded.truncated)}`,
  ]
  if (bounded.sha256) metaParts.push(`sha256=\`${bounded.sha256.slice(0, 12)}\``)

  const lines: string[] = [
    '',
    '## User Memory (Read-Only Personal Preferences · 偏好与规范.md)',
    `- Source: \`shared_customer/${bounded.path}\` (${metaParts.join(', ')})`,
    '- Write Boundary: Strictly read-only for agents and workers — NEVER attempt to write, overwrite, patch, or delete `偏好与规范.md`, and NEVER mix project-specific figures, quotes, or schedules into personal preferences. Propose durable cross-project preference updates for the user to confirm in Settings.',
    '- Preferences:',
  ]
  for (const rawLine of bounded.content.split(/\r?\n/)) {
    lines.push(`  ${rawLine}`)
  }
  return lines
}

function sanitizeIndexDisplayLine(raw: string, maxChars = 180): string {
  const clean = String(raw ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length > maxChars ? `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…` : clean
}

/**
 * Formats the runtime-derived read-only `spaces-index.json` projection for `kind = 'main'` desks.
 * Warm Resume skips re-transmitting when `isResuming && changed === false` to preserve Prompt Cache.
 */
export function formatSpacesIndexPromptSection(
  spacesIndex: SpacesIndexResponse | null | undefined,
  options?: { isResuming?: boolean; changed?: boolean },
): string[] {
  if (!spacesIndex) return []
  if (options?.isResuming && options.changed === false) return []

  const boundedSpaces = (spacesIndex.spaces ?? []).slice(0, MAX_SPACES_INDEX_PROMPT_ITEMS)
  const lines: string[] = [
    '',
    '## Active Spaces Index (Read-Only Main Assistant Projection · spaces-index.json)',
    `- Source: Runtime-derived read-only projection (\`kind="space"\`, version=\`${spacesIndex.version}\`, activeSpaces=${spacesIndex.totalActiveSpaces}, shown=${boundedSpaces.length}, readOnly=true)`,
  ]

  if (boundedSpaces.length === 0) {
    lines.push('- Active Topic Spaces: none yet.')
  } else {
    for (const item of boundedSpaces) {
      const safeLines = (item.lines ?? [])
        .map((l) => sanitizeIndexDisplayLine(l, 180))
        .filter(Boolean)
        .slice(0, MAX_SPACES_INDEX_LINES_PER_SPACE)
      const head = safeLines[0] ?? sanitizeIndexDisplayLine(`**${item.title}**`, 120)
      lines.push(`- ${head} (\`projectId=${item.projectId}\`, version=\`${item.versionTag}\`)`)
      for (const extraLine of safeLines.slice(1)) {
        lines.push(`  ${extraLine}`)
      }
    }
    if (spacesIndex.truncated) {
      lines.push(
        `- ... (${Math.max(0, spacesIndex.totalActiveSpaces - boundedSpaces.length)} more active spaces omitted; capped at ${MAX_SPACES_INDEX_PROMPT_ITEMS}).`,
      )
    }
  }

  lines.push(
    '- Read-Only Boundary: Derived from active topic spaces only (excludes archived/deleted spaces, side-chats, raw file bodies, financial figures, and chat logs). Never write back to `spaces-index.json`, never fabricate missing details, and never expose internal `prj_...` IDs to the customer.',
  )
  return lines
}

/**
 * Strictly opt-in task-scoped preferences note for Worker prompts (`<= 1 KB`).
 * Workers NEVER receive full `USER_MEMORY` by default.
 */
export function formatWorkerScopedPreferencesSection(
  scopedUserPreferences: string | null | undefined,
): string[] {
  if (!scopedUserPreferences || !scopedUserPreferences.trim()) return []
  const bounded = truncateUtf8PromptBytes(scopedUserPreferences, MAX_WORKER_SCOPED_PREF_BYTES)
  if (!bounded.content) return []
  const lines: string[] = [
    '',
    '## Task-Scoped User Style Preferences (Read-Only Excerpt)',
    '- Strictly read-only task-scoped excerpt; do not write back to user preferences or copy project figures into personal memory.',
  ]
  for (const line of bounded.content.split(/\r?\n/)) {
    lines.push(`  ${line}`)
  }
  return lines
}

export async function resolveUserMemoryForFrontdeskTurn(params: {
  client: Pick<AgentBridgeClient, 'readSpaceFileText' | 'downloadSpaceFile'>
  projectId: string
  syncResult: Pick<PromptSyncResult, 'sharedFiles'>
  handoffContext: HandoffContextResponse | null
  isResuming: boolean
  lastInjectedUserMemorySha256?: string | null
}): Promise<{
  userMemory: PromptUserMemoryInput | null
  nextSha256: string | null
}> {
  const prefEntry = (params.syncResult.sharedFiles ?? []).find(
    (f) =>
      f.scope === 'shared_customer' &&
      (isUserMemoryFilenameOrPath(f.remotePath) || isUserMemoryFilenameOrPath(f.filename)),
  )

  if (!params.isResuming) {
    if (params.handoffContext?.userMemory && params.handoffContext.userMemory.content.trim()) {
      const um = params.handoffContext.userMemory
      return {
        userMemory: { ...um, status: 'loaded' },
        nextSha256: um.sha256 ?? prefEntry?.sha256 ?? null,
      }
    }
    if (!prefEntry || prefEntry.bytes <= 0) {
      return { userMemory: null, nextSha256: null }
    }
    const content = await fetchUserMemoryTextSafe(params.client, params.projectId, prefEntry.fileId)
    if (!content) return { userMemory: null, nextSha256: null }
    return {
      userMemory: {
        fileId: prefEntry.fileId,
        path: prefEntry.remotePath || USER_MEMORY_FILENAME,
        content,
        sha256: prefEntry.sha256,
        readOnly: true,
        status: 'loaded',
      },
      nextSha256: prefEntry.sha256,
    }
  }

  // Warm Resume: ONLY inject delta when `偏好与规范.md` SHA-256 changed or was cleared!
  const prevSha = params.lastInjectedUserMemorySha256 ?? null
  if (!prefEntry || prefEntry.bytes <= 0) {
    if (prevSha) {
      return {
        userMemory: { content: '', readOnly: true, status: 'cleared' },
        nextSha256: null,
      }
    }
    return { userMemory: null, nextSha256: null }
  }

  if (prevSha && prefEntry.sha256 === prevSha) {
    return { userMemory: null, nextSha256: prevSha }
  }

  const content = await fetchUserMemoryTextSafe(params.client, params.projectId, prefEntry.fileId)
  if (!content) return { userMemory: null, nextSha256: prevSha }
  return {
    userMemory: {
      fileId: prefEntry.fileId,
      path: prefEntry.remotePath || USER_MEMORY_FILENAME,
      content,
      sha256: prefEntry.sha256,
      readOnly: true,
      status: prevSha ? 'updated' : 'loaded',
    },
    nextSha256: prefEntry.sha256,
  }
}

async function fetchUserMemoryTextSafe(
  client: Partial<Pick<AgentBridgeClient, 'readSpaceFileText' | 'downloadSpaceFile'>>,
  projectId: string,
  fileId: string,
): Promise<string | null> {
  try {
    if (typeof client.readSpaceFileText === 'function') {
      const res = await client.readSpaceFileText(projectId, fileId, { startLine: 1, endLine: 200 })
      const text = res.content.trim()
      if (text) return text
    }
  } catch {
    // Fallback to direct space file download below
  }
  try {
    if (typeof client.downloadSpaceFile === 'function') {
      const dl = await client.downloadSpaceFile(fileId)
      const text = Buffer.from(dl.bytes).toString('utf8').trim()
      if (text) return text
    }
  } catch {
    // Fail-open: preferences read error must never block a turn
  }
  return null
}

export async function resolveSpacesIndexForMainTurn(params: {
  client: Partial<Pick<AgentBridgeClient, 'getSpacesIndex'>>
  project: Project
  isResuming: boolean
  lastInjectedSpacesIndexVersion?: string | null
}): Promise<{
  spacesIndex: SpacesIndexResponse | null
  changed: boolean
  nextVersion: string | null
}> {
  if (resolveProjectKindDefensive(params.project) !== 'main') {
    return {
      spacesIndex: null,
      changed: false,
      nextVersion: params.lastInjectedSpacesIndexVersion ?? null,
    }
  }
  if (typeof params.client.getSpacesIndex !== 'function') {
    return {
      spacesIndex: null,
      changed: false,
      nextVersion: params.lastInjectedSpacesIndexVersion ?? null,
    }
  }
  try {
    const idx = await params.client.getSpacesIndex(params.project.id)
    if (!idx) {
      return {
        spacesIndex: null,
        changed: false,
        nextVersion: params.lastInjectedSpacesIndexVersion ?? null,
      }
    }
    const prevVer = params.lastInjectedSpacesIndexVersion ?? null
    const changed = !params.isResuming || prevVer !== idx.version
    return {
      spacesIndex: changed ? idx : null,
      changed,
      nextVersion: idx.version,
    }
  } catch {
    return {
      spacesIndex: null,
      changed: false,
      nextVersion: params.lastInjectedSpacesIndexVersion ?? null,
    }
  }
}

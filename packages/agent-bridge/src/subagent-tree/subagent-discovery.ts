// Subagent creation payload parsing, tool-call summaries, and lock-safe native `/swarm` `members.json` discovery.
import { lstat, readFile } from 'node:fs/promises'
import { sanitizeEdgeText } from '../edge-filter.ts'
import {
  DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS,
  RETRYABLE_LOCK_FS_ERRORS,
  getAgySwarmMembersPath,
  isSafeConversationId,
  normalizeRetryDelays,
  sleep,
  type CreatedSubagentPayload,
  type DiscoveredChildEdge,
} from './types-and-paths.ts'

/**
 * Decode plain string arguments and JSON-encoded string literals (e.g. `'"Project Orchestrator"'`)
 * stored in `agy` `transcript.jsonl` `tool_calls[].args`.
 */
export function unwrapTranscriptArg(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined
  let current = val.trim()
  if (!current) return undefined

  for (let i = 0; i < 2; i += 1) {
    if (current.startsWith('"') && current.endsWith('"') && current.length >= 2) {
      try {
        const parsed = JSON.parse(current)
        if (typeof parsed === 'string') {
          current = parsed.trim()
          continue
        }
      } catch {
        break
      }
    }
    break
  }

  return current.length > 0 ? current : undefined
}

function extractBalancedJsonObject(text: string, openBraceIndex: number): string | null {
  if (openBraceIndex < 0 || text[openBraceIndex] !== '{') return null
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return text.slice(openBraceIndex, i + 1)
      }
    }
  }
  return null
}

/**
 * Extract created subagent metadata from `invoke_subagent` `GENERIC` tool result text:
 * `"Created the following subagent:\n{...}\n<prose>"`
 * Uses balanced-brace JSON extraction with regex fallback.
 */
export function extractCreatedSubagentPayload(rawText: string): CreatedSubagentPayload | null {
  if (!rawText || typeof rawText !== 'string') return null
  const marker = 'Created the following subagent:'
  const markerIdx = rawText.indexOf(marker)
  if (markerIdx < 0) {
    return null
  }
  const searchSlice = rawText.slice(markerIdx + marker.length)

  const braceOffset = searchSlice.indexOf('{')
  if (braceOffset >= 0) {
    const jsonChunk = extractBalancedJsonObject(searchSlice, braceOffset)
    if (jsonChunk) {
      try {
        const obj = JSON.parse(jsonChunk) as Record<string, unknown>
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const convId =
            unwrapTranscriptArg(obj.conversationId) ??
            unwrapTranscriptArg(obj.conversation_id) ??
            unwrapTranscriptArg(obj.subagent_conversation_id)
          if (convId) {
            const role = unwrapTranscriptArg(obj.role ?? obj.Role)
            const typeName = unwrapTranscriptArg(obj.typeName ?? obj.TypeName ?? obj.type_name)
            const model = unwrapTranscriptArg(obj.model ?? obj.Model)
            return {
              conversationId: convId,
              ...(role ? { role } : {}),
              ...(typeName ? { typeName } : {}),
              ...(model ? { model } : {}),
            }
          }
        }
      } catch {
        // Fall through to regex fallback
      }
    }
  }

  const convMatch = searchSlice.match(
    /"(?:conversationId|conversation_id|subagent_conversation_id)"\s*:\s*"([^"]+)"/,
  )
  if (!convMatch?.[1]) return null
  const convId = convMatch[1].trim()
  if (!convId) return null

  const roleMatch = searchSlice.match(/"(?:role|Role)"\s*:\s*"([^"]+)"/)
  const typeMatch = searchSlice.match(/"(?:typeName|TypeName|type_name)"\s*:\s*"([^"]+)"/)
  const modelMatch = searchSlice.match(/"(?:model|Model)"\s*:\s*"([^"]+)"/)
  return {
    conversationId: convId,
    ...(roleMatch?.[1]?.trim() ? { role: roleMatch[1].trim() } : {}),
    ...(typeMatch?.[1]?.trim() ? { typeName: typeMatch[1].trim() } : {}),
    ...(modelMatch?.[1]?.trim() ? { model: modelMatch[1].trim() } : {}),
  }
}

export function extractGenericStepText(obj: Record<string, unknown>): string {
  const candidates = [obj.text, obj.content, obj.output, obj.result, obj.message, obj.error]
  const parts: string[] = []
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) {
      parts.push(c)
    } else if (c && typeof c === 'object') {
      try {
        parts.push(JSON.stringify(c))
      } catch {
        // ignore unserializable
      }
    }
  }
  return parts.join('\n')
}

export function summarizeToolCall(
  name: string,
  args: Record<string, unknown> | undefined,
): string {
  if (!args) return name
  const role = unwrapTranscriptArg(args.Role ?? args.role)
  const target =
    unwrapTranscriptArg(
      args.Path ?? args.path ?? args.targetScope ?? args.projectId ?? args.fileId,
    ) ?? unwrapTranscriptArg(args.CommandLine ?? args.query)
  const detailParts: string[] = []
  if (role) detailParts.push(role)
  if (target) detailParts.push(target)
  const raw = detailParts.length > 0 ? `${name}: ${detailParts.join(' · ')}` : name
  return sanitizeEdgeText(raw, { maxChars: 160 }) || name
}

export interface SwarmMembersFsHooks {
  lstat?: typeof lstat
  readFile?: typeof readFile
}

export interface ReadSwarmMemberChildrenOptions {
  retryDelaysMs?: readonly number[]
  fsHooks?: SwarmMembersFsHooks
}

function parseSwarmMembersJson(raw: string, parentConversationId: string): DiscoveredChildEdge[] {
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as Record<string, unknown>
  const rawMembers = Array.isArray(parsed)
    ? parsed
    : Array.isArray(root.members)
      ? root.members
      : root.members && typeof root.members === 'object'
        ? Object.entries(root.members as Record<string, unknown>).map(([name, val]) =>
            val && typeof val === 'object' && !Array.isArray(val)
              ? { ...(val as Record<string, unknown>), _memberName: name }
              : val,
          )
        : []

  const cleanParentId = parentConversationId.trim()
  const out: DiscoveredChildEdge[] = []
  for (const item of rawMembers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const cid =
      unwrapTranscriptArg(rec.conversation_id) ?? unwrapTranscriptArg(rec.conversationId)
    if (!cid || !isSafeConversationId(cid) || cid === cleanParentId) continue
    const role =
      unwrapTranscriptArg(rec.role) ?? unwrapTranscriptArg(rec._memberName) ?? 'swarm_worker'
    const model =
      unwrapTranscriptArg(rec.applied_model) ??
      unwrapTranscriptArg(rec.model) ??
      unwrapTranscriptArg(rec.desired_model)
    out.push({
      conversationId: cid,
      role,
      typeName: 'swarm',
      ...(model ? { model } : {}),
    })
  }
  return out
}

/**
 * Discover native `/swarm` worker conversations from `.system_generated/swarm/members.json`.
 * - Returns `[]` immediately on `ENOENT`/`ENOTDIR` (0ms penalty for non-swarm conversations).
 * - Retries transient Windows file-lock errors (`EBUSY`/`EPERM`/`EACCES`) and mid-write partial
 *   JSON (`SyntaxError`) according to `retryDelaysMs` so active swarm workers are never dropped
 *   from billing or the live Studio team tree.
 */
export async function readSwarmMemberChildren(
  conversationId: string,
  env?: Record<string, string | undefined>,
  options: ReadSwarmMemberChildrenOptions = {},
): Promise<DiscoveredChildEdge[]> {
  if (!isSafeConversationId(conversationId)) return []
  let membersPath: string
  try {
    membersPath = getAgySwarmMembersPath(conversationId, env)
  } catch {
    return []
  }

  const delays = normalizeRetryDelays(options.retryDelaysMs ?? DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS)
  const statFn = options.fsHooks?.lstat ?? lstat
  const readFn = options.fsHooks?.readFile ?? readFile

  for (let i = 0; i < delays.length; i += 1) {
    const delay = delays[i] ?? 0
    if (delay > 0) {
      await sleep(delay)
    }
    try {
      const st = await statFn(membersPath)
      if (st.isSymbolicLink() || !st.isFile()) return []
      const raw = await readFn(membersPath, 'utf8')
      return parseSwarmMembersJson(raw, conversationId)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return []
      }
      const isRetryable = RETRYABLE_LOCK_FS_ERRORS.has(code) || err instanceof SyntaxError
      if (!isRetryable || i === delays.length - 1) {
        return []
      }
    }
  }
  return []
}

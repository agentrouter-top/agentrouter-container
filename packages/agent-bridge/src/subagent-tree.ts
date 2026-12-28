// Recursive `agy` `transcript.jsonl` Subagent Tree Discovery, Cycle/Bounds Guard,
// Windows Lock-Safe Reader, `RUNNING`-Step Clamp, and Deterministic Full-Tree Token Billing.
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  ConversationUsageSteps,
  ModelUsageBreakdown,
  UsageReportStep,
} from '@agentrouter-top/container-protocol'
import { computeBillableTokens } from '@agentrouter-top/container-protocol'
import {
  sanitizeEdgeText,
  type SubagentTreeSnapshot,
  type SubagentTreeSnapshotNode,
} from './edge-filter.ts'

export const DEFAULT_SUBAGENT_MAX_DEPTH = 6
export const DEFAULT_SUBAGENT_MAX_NODES = 128
export const DEFAULT_SUBAGENT_MAX_CONCURRENT_READS = 4
export const DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS: readonly number[] = [0, 50, 150, 300]
export const MAX_SAFE_CONVERSATION_ID_LENGTH = 128
export const MAX_USAGE_ROLE_LENGTH = 120
export const MAX_USAGE_TYPE_NAME_LENGTH = 120
export const MAX_USAGE_MODEL_LENGTH = 128

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9._-]+$/
const RETRYABLE_FS_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT'])

function clampOptionalField(val: string | undefined, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined
}

export interface CreatedSubagentPayload {
  conversationId: string
  role?: string
  typeName?: string
  model?: string
}

export interface ExtractAgyTranscriptStepsResult {
  steps: UsageReportStep[]
  maxStepIndex: number
  foundFile: boolean
}

export interface CollectAgySubagentTreeUsageOptions {
  projectId?: string
  rootConversationId: string
  cursors?: Readonly<Record<string, number>>
  env?: Record<string, string | undefined>
  maxDepth?: number
  maxNodes?: number
  maxConcurrentReads?: number
  retryDelaysMs?: readonly number[]
  rootRole?: string
  rootTypeName?: string
  rootModel?: string
}

export interface AgySubagentTreeUsageResult {
  conversationSteps: ConversationUsageSteps[]
  totals: {
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
    totalSteps: number
  }
  byModel: Record<string, ModelUsageBreakdown>
  subagentRunsCount: number
  nextCursors: Record<string, number>
  treeSnapshot: SubagentTreeSnapshot
  foundRootFile: boolean
  idempotencyKey: string | null
  hasRunningBillableStep: boolean
}

export interface CollectBaselineTreeCursorsOptions {
  rootConversationId: string
  existingCursors?: Readonly<Record<string, number>>
  env?: Record<string, string | undefined>
  maxDepth?: number
  maxNodes?: number
  maxConcurrentReads?: number
  retryDelaysMs?: readonly number[]
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseNonNegInt(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 0
  return Math.floor(val)
}

function hasPositiveTokenCount(obj: Record<string, unknown>): boolean {
  return (
    parseNonNegInt(obj.input_tokens) > 0 ||
    parseNonNegInt(obj.cache_read_tokens) > 0 ||
    parseNonNegInt(obj.output_tokens) > 0
  )
}

/**
 * Determine whether a transcript step is an LLM-producing / billable step whose token counts may
 * still be streaming while `status === "RUNNING"`.
 *
 * Non-billable tool/lifecycle steps (`GENERIC`, `TOOL_RESULT`, `USER_INPUT`, `SYSTEM_MESSAGE`,
 * `ERROR_MESSAGE`) with 0 tokens frequently remain `status: "RUNNING"` permanently in `agy`'s
 * append-only `transcript.jsonl` when a command or background task is detached; they MUST NEVER
 * freeze billing or clamp `maxCompletedStepIndex` for subsequent `PLANNER_RESPONSE` / `CHECKPOINT` steps.
 */
function isBillableStepCandidate(obj: Record<string, unknown>): boolean {
  if (hasPositiveTokenCount(obj)) return true
  const stepType = typeof obj.type === 'string' ? obj.type.trim().toUpperCase() : ''
  return stepType === 'PLANNER_RESPONSE' || stepType === 'CHECKPOINT'
}

function parseOptionalIsoDate(val: unknown): string | undefined {
  if (typeof val !== 'string' || !val.trim()) return undefined
  const ms = Date.parse(val)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

/**
 * Resolve the Antigravity (`agy`) CLI App Data directory containing `brain/<conversationId>/.system_generated/logs/transcript.jsonl`.
 */
export function resolveAgyAppDataDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.AGY_APP_DATA_DIR?.trim() || env.ANTIGRAVITY_APP_DATA_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  return path.join(os.homedir(), '.gemini', 'antigravity-cli')
}

/**
 * Validate that a `conversationId` is a safe single path segment (strict safe charset, `<= 128` chars,
 * no path separators, traversal sequences, whitespace, or null bytes).
 */
export function isSafeConversationId(conversationId: string): boolean {
  const cleanId = conversationId.trim()
  return Boolean(
    cleanId &&
      cleanId.length <= MAX_SAFE_CONVERSATION_ID_LENGTH &&
      SAFE_CONVERSATION_ID_RE.test(cleanId) &&
      cleanId !== '.' &&
      cleanId !== '..' &&
      !cleanId.includes('..'),
  )
}

/**
 * Resolve `transcript.jsonl` path for an `agy` conversationId with strict path-traversal protection.
 * Never trusts arbitrary filesystem paths from `logAbsoluteUri`.
 */
export function getAgyTranscriptPath(
  conversationId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const cleanId = conversationId.trim()
  if (!isSafeConversationId(cleanId)) {
    throw new Error(`Invalid conversationId for transcript path: ${conversationId}`)
  }
  return path.join(
    resolveAgyAppDataDir(env),
    'brain',
    cleanId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  )
}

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
  const searchSlice = markerIdx >= 0 ? rawText.slice(markerIdx + marker.length) : rawText
  if (markerIdx < 0) {
    return null
  }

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

async function readTranscriptWithRetry(
  transcriptPath: string,
  retryDelaysMs: readonly number[],
): Promise<{ foundFile: boolean; raw: string }> {
  for (let i = 0; i < retryDelaysMs.length; i += 1) {
    const delay = retryDelaysMs[i] ?? 0
    if (delay > 0) {
      await sleep(delay)
    }
    try {
      const st = await lstat(transcriptPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        return { foundFile: false, raw: '' }
      }
      const raw = await readFile(transcriptPath, 'utf8')
      return { foundFile: true, raw }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (!RETRYABLE_FS_ERRORS.has(code) && i === retryDelaysMs.length - 1) {
        return { foundFile: false, raw: '' }
      }
    }
  }
  return { foundFile: false, raw: '' }
}

interface PendingToolCall {
  name: string
  toolCallId?: string
  role?: string
  typeName?: string
  model?: string
}

interface DiscoveredChildEdge {
  conversationId: string
  role?: string
  typeName?: string
  model?: string
}

interface ParsedTranscriptData {
  foundFile: boolean
  earliestRunningStepIndex: number | null
  maxCompletedStepIndex: number
  billedSteps: UsageReportStep[]
  children: DiscoveredChildEdge[]
  allStepsTotals: {
    stepCount: number
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
  }
  primaryModel?: string
  status: 'running' | 'done' | 'error'
  toolNames: string[]
  toolSummaries: string[]
  thinkingSummary?: string
}

function extractGenericStepText(obj: Record<string, unknown>): string {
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

function summarizeToolCall(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return name
  const role = unwrapTranscriptArg(args.Role ?? args.role)
  const target =
    unwrapTranscriptArg(args.Path ?? args.path ?? args.targetScope ?? args.projectId ?? args.fileId) ??
    unwrapTranscriptArg(args.CommandLine ?? args.query)
  const detailParts: string[] = []
  if (role) detailParts.push(role)
  if (target) detailParts.push(target)
  const raw = detailParts.length > 0 ? `${name}: ${detailParts.join(' · ')}` : name
  return sanitizeEdgeText(raw, { maxChars: 160 }) || name
}

function parseTranscriptContent(
  raw: string,
  afterStepIndex: number,
): Omit<ParsedTranscriptData, 'foundFile'> {
  const lines = raw.split(/\r?\n/)
  const parsedEntries: Array<{ stepIndex: number | null; obj: Record<string, unknown> }> = []
  const latestByStepIndex = new Map<
    number,
    { status: string | undefined; isBillableCandidate: boolean }
  >()

  let sawError = false
  let highestStepIndex = -1

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith('{')) continue
    let obj: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      obj = parsed as Record<string, unknown>
    } catch {
      // Partial / malformed trailing JSONL line — ignore safely
      continue
    }

    const rawStepIndex = obj.step_index
    const stepIndex =
      typeof rawStepIndex === 'number' && Number.isInteger(rawStepIndex) && rawStepIndex >= 0
        ? rawStepIndex
        : null

    if (stepIndex !== null) {
      latestByStepIndex.set(stepIndex, {
        status: typeof obj.status === 'string' ? obj.status : undefined,
        isBillableCandidate: isBillableStepCandidate(obj),
      })
      if (stepIndex > highestStepIndex) {
        highestStepIndex = stepIndex
      }
    }
    if (
      obj.status === 'ERROR' ||
      obj.status === 'FAILED' ||
      obj.status === 'FAILURE' ||
      obj.is_error === true
    ) {
      sawError = true
    }

    parsedEntries.push({ stepIndex, obj })
  }

  let earliestRunningStepIndex: number | null = null
  for (const [idx, info] of latestByStepIndex.entries()) {
    if (
      info.status === 'RUNNING' &&
      info.isBillableCandidate &&
      (earliestRunningStepIndex === null || idx < earliestRunningStepIndex)
    ) {
      earliestRunningStepIndex = idx
    }
  }
  const hasTrailingRunningStep =
    highestStepIndex >= 0 && latestByStepIndex.get(highestStepIndex)?.status === 'RUNNING'

  const billedMap = new Map<number, UsageReportStep>()
  const completedAllMap = new Map<
    number,
    { inputTokens: number; cacheReadTokens: number; outputTokens: number }
  >()
  let maxCompletedStepIndex = afterStepIndex

  const byToolCallId = new Map<string, PendingToolCall>()
  const pendingToolCalls: PendingToolCall[] = []
  const discoveredChildrenMap = new Map<string, DiscoveredChildEdge>()

  let primaryModel: string | undefined

  const toolNameSet = new Set<string>()
  const toolSummaryList: string[] = []
  let latestThinking: string | undefined

  for (const { stepIndex, obj } of parsedEntries) {
    const isBlockedByRunning =
      (obj.status === 'RUNNING' && isBillableStepCandidate(obj)) ||
      (earliestRunningStepIndex !== null &&
        stepIndex !== null &&
        stepIndex >= earliestRunningStepIndex)

    // Always scan FULL graph (0..N) for invoke_subagent calls and GENERIC subagent creation results
    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
    for (const rawTc of toolCalls) {
      if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) continue
      const tc = rawTc as Record<string, unknown>
      const name = typeof tc.name === 'string' ? tc.name.trim() : ''
      if (!name) continue

      toolNameSet.add(name)
      const rawArgs = tc.args ?? tc.arguments
      let args: Record<string, unknown> | undefined
      if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        args = rawArgs as Record<string, unknown>
      } else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
        try {
          const parsedArgs = JSON.parse(rawArgs)
          if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
            args = parsedArgs as Record<string, unknown>
          }
        } catch {
          // ignore malformed args string
        }
      }
      if (toolSummaryList.length < 32) {
        const sum = summarizeToolCall(name, args)
        if (sum) toolSummaryList.push(sum)
      }

      const toolCallId =
        typeof tc.id === 'string' && tc.id.trim()
          ? tc.id.trim()
          : typeof tc.tool_call_id === 'string' && tc.tool_call_id.trim()
            ? tc.tool_call_id.trim()
            : undefined
      const pending: PendingToolCall = {
        name,
        toolCallId,
        ...(name === 'invoke_subagent'
          ? {
              role: unwrapTranscriptArg(args?.Role ?? args?.role),
              typeName: unwrapTranscriptArg(args?.TypeName ?? args?.typeName ?? args?.type_name),
              model: unwrapTranscriptArg(args?.Model ?? args?.model),
            }
          : {}),
      }
      pendingToolCalls.push(pending)
      if (toolCallId) {
        byToolCallId.set(toolCallId, pending)
      }
    }

    // Extract thinking summary from completed/all planner entries (sanitized later by edge-filter)
    const rawThinking =
      typeof obj.thinking === 'string'
        ? obj.thinking
        : typeof obj.thought === 'string'
          ? obj.thought
          : undefined
    if (rawThinking && rawThinking.trim()) {
      const cleaned = sanitizeEdgeText(rawThinking, { maxChars: 300 })
      if (cleaned) latestThinking = cleaned
    }

    // Pair GENERIC / tool-result steps with pending tool_calls (with strict FIFO drift & error protection!)
    const stepType = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
    if (stepType === 'GENERIC' || stepType === 'TOOL_RESULT' || stepType === '') {
      const genericToolCallId =
        typeof obj.tool_call_id === 'string' && obj.tool_call_id.trim()
          ? obj.tool_call_id.trim()
          : typeof obj.toolCallId === 'string' && obj.toolCallId.trim()
            ? obj.toolCallId.trim()
            : typeof obj.call_id === 'string' && obj.call_id.trim()
              ? obj.call_id.trim()
              : undefined

      const isStepError =
        obj.status === 'ERROR' ||
        obj.status === 'FAILED' ||
        obj.status === 'FAILURE' ||
        obj.is_error === true
      const genericText = extractGenericStepText(obj)
      let created = isStepError ? null : extractCreatedSubagentPayload(genericText)
      if (!created && !isStepError) {
        const matchedCall = genericToolCallId ? byToolCallId.get(genericToolCallId) : undefined
        const directConvId =
          unwrapTranscriptArg(obj.subagent_conversation_id) ??
          (matchedCall?.name === 'invoke_subagent'
            ? unwrapTranscriptArg(obj.conversationId ?? obj.conversation_id)
            : undefined)
        if (directConvId) {
          created = {
            conversationId: directConvId,
            role: unwrapTranscriptArg(obj.role ?? obj.Role),
            typeName: unwrapTranscriptArg(obj.typeName ?? obj.TypeName),
            model: unwrapTranscriptArg(obj.model ?? obj.Model),
          }
        }
      }

      const validCreated =
        created && isSafeConversationId(created.conversationId) ? created : null

      if (genericToolCallId && byToolCallId.has(genericToolCallId)) {
        const matched = byToolCallId.get(genericToolCallId)!
        byToolCallId.delete(genericToolCallId)
        const fifoIdx = pendingToolCalls.indexOf(matched)
        if (fifoIdx >= 0) pendingToolCalls.splice(fifoIdx, 1)

        if (matched.name === 'invoke_subagent' && validCreated) {
          const cleanId = validCreated.conversationId.trim()
          discoveredChildrenMap.set(cleanId, {
            conversationId: cleanId,
            role: matched.role ?? validCreated.role,
            typeName: matched.typeName ?? validCreated.typeName,
            model: matched.model ?? validCreated.model,
          })
        }
      } else if (validCreated) {
        // Consume up to and including the first pending invoke_subagent entry
        const subIdx = pendingToolCalls.findIndex((p) => p.name === 'invoke_subagent')
        let matchedSub: PendingToolCall | undefined
        if (subIdx >= 0) {
          const removed = pendingToolCalls.splice(0, subIdx + 1)
          for (const item of removed) {
            if (item.toolCallId) byToolCallId.delete(item.toolCallId)
          }
          matchedSub = removed[removed.length - 1]
        }
        const cleanId = validCreated.conversationId.trim()
        discoveredChildrenMap.set(cleanId, {
          conversationId: cleanId,
          role: matchedSub?.role ?? validCreated.role,
          typeName: matchedSub?.typeName ?? validCreated.typeName,
          model: matchedSub?.model ?? validCreated.model,
        })
      } else {
        const explicitToolName = unwrapTranscriptArg(obj.tool_name ?? obj.name)
        const mentionsOtherTool =
          (explicitToolName !== undefined && explicitToolName !== 'invoke_subagent') ||
          (/\b(?:run_command|write_file|read_file|edit_file|search_web|send_message|container_[a-z_]+)\b/i.test(
            genericText,
          ) &&
            !/\binvoke_subagent\b/i.test(genericText))

        if (explicitToolName === 'invoke_subagent' || (isStepError && /\binvoke_subagent\b/i.test(genericText))) {
          const subIdx = pendingToolCalls.findIndex((p) => p.name === 'invoke_subagent')
          if (subIdx >= 0) {
            const removed = pendingToolCalls.splice(0, subIdx + 1)
            for (const item of removed) {
              if (item.toolCallId) byToolCallId.delete(item.toolCallId)
            }
          }
        } else if (pendingToolCalls.length > 0) {
          const head = pendingToolCalls[0]!
          if (head.name !== 'invoke_subagent') {
            const popped = pendingToolCalls.shift()
            if (popped?.toolCallId) byToolCallId.delete(popped.toolCallId)
          } else if (isStepError && !mentionsOtherTool) {
            // Failed tool step directly following an invoke_subagent call with no other tool named -> discard failed pending invoke_subagent
            const popped = pendingToolCalls.shift()
            if (popped?.toolCallId) byToolCallId.delete(popped.toolCallId)
          }
        }
      }
    }

    if (stepIndex === null || isBlockedByRunning) {
      continue
    }

    // Never advance the watermark onto a still-RUNNING step (protects trailing unknown/future
    // step types that start at 0 tokens while still allowing later DONE steps to advance past
    // permanent mid-transcript GENERIC:RUNNING background-task lines).
    if (obj.status !== 'RUNNING' && stepIndex > maxCompletedStepIndex) {
      maxCompletedStepIndex = stepIndex
    }

    const inputTokens = parseNonNegInt(obj.input_tokens)
    const cacheReadTokens = parseNonNegInt(obj.cache_read_tokens)
    const outputTokens = parseNonNegInt(obj.output_tokens)
    const model = clampOptionalField(
      typeof obj.model === 'string' ? obj.model : undefined,
      MAX_USAGE_MODEL_LENGTH,
    )
    if (model) {
      primaryModel = model
    }

    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
      continue
    }

    completedAllMap.set(stepIndex, { inputTokens, cacheReadTokens, outputTokens })

    if (stepIndex <= afterStepIndex) {
      continue
    }

    const createdAt = parseOptionalIsoDate(obj.created_at)
    billedMap.set(stepIndex, {
      stepIndex,
      ...(model ? { model } : {}),
      inputTokens,
      cacheReadTokens,
      outputTokens,
      ...(createdAt ? { createdAt } : {}),
    })
  }

  // Clamp maxCompletedStepIndex strictly below earliestRunningStepIndex (billable/LLM steps only)
  if (earliestRunningStepIndex !== null) {
    const runningClamp = earliestRunningStepIndex - 1
    if (maxCompletedStepIndex > runningClamp) {
      maxCompletedStepIndex = Math.max(afterStepIndex, runningClamp)
    }
  }

  let allStepCount = 0
  let allInputTokens = 0
  let allCacheReadTokens = 0
  let allOutputTokens = 0
  for (const totals of completedAllMap.values()) {
    allStepCount += 1
    allInputTokens += totals.inputTokens
    allCacheReadTokens += totals.cacheReadTokens
    allOutputTokens += totals.outputTokens
  }

  const billedSteps = [...billedMap.values()]
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((step) => (!step.model && primaryModel ? { ...step, model: primaryModel } : step))
  const finalStatus: 'running' | 'done' | 'error' =
    earliestRunningStepIndex !== null || hasTrailingRunningStep
      ? 'running'
      : sawError
        ? 'error'
        : 'done'

  return {
    earliestRunningStepIndex,
    maxCompletedStepIndex,
    billedSteps,
    children: [...discoveredChildrenMap.values()],
    allStepsTotals: {
      stepCount: allStepCount,
      inputTokens: allInputTokens,
      cacheReadTokens: allCacheReadTokens,
      outputTokens: allOutputTokens,
    },
    primaryModel,
    status: finalStatus,
    toolNames: [...toolNameSet].slice(0, 64),
    toolSummaries: toolSummaryList.slice(0, 32),
    ...(latestThinking ? { thinkingSummary: latestThinking } : {}),
  }
}

/**
 * Read new model-token steps from a single `agy` `transcript.jsonl` strictly after `afterStepIndex`.
 * Enforces Windows file-lock retry (`[0, 50, 150, 300]ms`) and strict `RUNNING`-step clamping.
 */
export async function extractAgyTranscriptSteps(
  conversationId: string,
  afterStepIndex: number,
  options: {
    env?: Record<string, string | undefined>
    retryDelaysMs?: readonly number[]
  } = {},
): Promise<ExtractAgyTranscriptStepsResult> {
  let transcriptPath: string
  try {
    transcriptPath = getAgyTranscriptPath(conversationId, options.env)
  } catch {
    return { steps: [], maxStepIndex: afterStepIndex, foundFile: false }
  }

  const delays = options.retryDelaysMs ?? DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS
  const { foundFile, raw } = await readTranscriptWithRetry(transcriptPath, delays)
  if (!foundFile) {
    return { steps: [], maxStepIndex: afterStepIndex, foundFile: false }
  }

  const parsed = parseTranscriptContent(raw, afterStepIndex)
  return {
    steps: parsed.billedSteps,
    maxStepIndex: parsed.maxCompletedStepIndex,
    foundFile: true,
  }
}

/**
 * Deterministic idempotency key builder for single-root or multi-conversation tree usage reports.
 */
export function buildAgyTreeUsageIdempotencyKey(
  projectId: string,
  rootConversationId: string,
  conversationSteps: readonly ConversationUsageSteps[],
): string | null {
  const nonEmpty = conversationSteps.filter((c) => c.steps.length > 0)
  if (nonEmpty.length === 0) return null

  if (nonEmpty.length === 1 && nonEmpty[0]!.conversationId === rootConversationId) {
    const steps = nonEmpty[0]!.steps
    const firstIdx = steps[0]!.stepIndex
    const lastIdx = steps[steps.length - 1]!.stepIndex
    return `agy:${projectId}:${rootConversationId}:${firstIdx}-${lastIdx}`
  }

  const rangeParts = nonEmpty
    .map((c) => {
      const sorted = [...c.steps].sort((a, b) => a.stepIndex - b.stepIndex)
      return `${c.conversationId}:${sorted[0]!.stepIndex}-${sorted[sorted.length - 1]!.stepIndex}`
    })
    .sort()
  const digest16 = createHash('sha256').update(rangeParts.join(',')).digest('hex').slice(0, 16)
  return `agy-tree:${projectId}:${rootConversationId}:${digest16}`
}

async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const concurrency = Math.max(1, Math.floor(limit))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = nextIndex
      nextIndex += 1
      if (idx >= items.length) return
      results[idx] = await worker(items[idx]!)
    }
  })

  await Promise.all(runners)
  return results
}

interface TraversalQueueItem {
  conversationId: string
  parentConversationId: string | null
  depth: number
  role: string
  typeName?: string
  model?: string
}

async function readSwarmMemberChildren(
  conversationId: string,
  env?: Record<string, string | undefined>,
): Promise<DiscoveredChildEdge[]> {
  if (!isSafeConversationId(conversationId)) return []
  const membersPath = path.join(
    resolveAgyAppDataDir(env),
    'brain',
    conversationId.trim(),
    '.system_generated',
    'swarm',
    'members.json',
  )
  try {
    const st = await lstat(membersPath)
    if (st.isSymbolicLink() || !st.isFile()) return []
    const raw = await readFile(membersPath, 'utf8')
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
    const out: DiscoveredChildEdge[] = []
    for (const item of rawMembers) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const cid =
        unwrapTranscriptArg(rec.conversation_id) ?? unwrapTranscriptArg(rec.conversationId)
      if (!cid || !isSafeConversationId(cid) || cid === conversationId.trim()) continue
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
  } catch {
    return []
  }
}

/**
 * Recursively traverse an `agy` root conversation and all nested subagent `transcript.jsonl` files.
 * - Full-graph (`0..N`) discovery ensures earlier-turn subagents are always rediscovered in later turns.
 * - Billing steps strictly filter `step_index > (cursors[convId] ?? -1)` and `< earliestRunningStepIndex`.
 * - Cycle/diamond protection (`visited: Set<string>`), depth/node/concurrency bounds, and Windows retry.
 */
export async function collectAgySubagentTreeUsage(
  options: CollectAgySubagentTreeUsageOptions,
): Promise<AgySubagentTreeUsageResult> {
  const maxDepth = Math.max(0, options.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH)
  const maxNodes = Math.max(1, options.maxNodes ?? DEFAULT_SUBAGENT_MAX_NODES)
  const maxConcurrentReads = Math.max(
    1,
    options.maxConcurrentReads ?? DEFAULT_SUBAGENT_MAX_CONCURRENT_READS,
  )
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS
  const cursors = options.cursors ?? {}
  const nextCursors: Record<string, number> = { ...cursors }

  if (!isSafeConversationId(options.rootConversationId)) {
    return {
      conversationSteps: [],
      totals: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalSteps: 0 },
      byModel: {},
      subagentRunsCount: 0,
      nextCursors,
      treeSnapshot: {
        rootConversationId: options.rootConversationId,
        totalNodes: 0,
        truncated: false,
        nodes: [],
      },
      foundRootFile: false,
      idempotencyKey: null,
      hasRunningBillableStep: false,
    }
  }

  const visited = new Set<string>([options.rootConversationId])
  let truncated = false
  let foundRootFile = false
  let hasRunningBillableStep = false

  let currentWave: TraversalQueueItem[] = [
    {
      conversationId: options.rootConversationId,
      parentConversationId: null,
      depth: 0,
      role: options.rootRole?.trim() || 'coordinator',
      ...(options.rootTypeName ? { typeName: options.rootTypeName } : {}),
      ...(options.rootModel ? { model: options.rootModel } : {}),
    },
  ]

  const nodes: SubagentTreeSnapshotNode[] = []
  const conversationSteps: ConversationUsageSteps[] = []
  const byModel: Record<string, ModelUsageBreakdown> = {}

  let totalInput = 0
  let totalCacheRead = 0
  let totalOutput = 0
  let totalBilledSteps = 0

  while (currentWave.length > 0) {
    const waveResults = await runWithConcurrencyLimit(
      currentWave,
      maxConcurrentReads,
      async (item) => {
        let transcriptPath: string
        try {
          transcriptPath = getAgyTranscriptPath(item.conversationId, options.env)
        } catch {
          return { item, foundFile: false, parsed: null }
        }
        const prevCursor = cursors[item.conversationId] ?? -1
        const { foundFile, raw } = await readTranscriptWithRetry(transcriptPath, retryDelaysMs)
        if (!foundFile) {
          return { item, foundFile: false, parsed: null }
        }
        const parsed = parseTranscriptContent(raw, prevCursor)
        const swarmChildren = await readSwarmMemberChildren(item.conversationId, options.env)
        return { item, foundFile: true, parsed, swarmChildren }
      },
    )

    const nextWave: TraversalQueueItem[] = []

    for (const { item, foundFile, parsed, swarmChildren } of waveResults) {
      if (item.depth === 0) {
        foundRootFile = foundFile
      }
      if (parsed?.earliestRunningStepIndex !== null && parsed?.earliestRunningStepIndex !== undefined) {
        hasRunningBillableStep = true
      }

      const effectiveModel = parsed?.primaryModel ?? item.model
      const prevCursor = cursors[item.conversationId] ?? -1
      if (parsed) {
        nextCursors[item.conversationId] = Math.max(prevCursor, parsed.maxCompletedStepIndex)
      }

      nodes.push({
        conversationId: item.conversationId,
        parentConversationId: item.parentConversationId,
        role: item.role,
        ...(item.typeName ? { typeName: item.typeName } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        depth: item.depth,
        status: parsed ? parsed.status : 'running',
        stepCount: parsed ? parsed.allStepsTotals.stepCount : 0,
        inputTokens: parsed ? parsed.allStepsTotals.inputTokens : 0,
        cacheReadTokens: parsed ? parsed.allStepsTotals.cacheReadTokens : 0,
        outputTokens: parsed ? parsed.allStepsTotals.outputTokens : 0,
        ...(parsed && parsed.toolNames.length > 0 ? { toolNames: parsed.toolNames } : {}),
        ...(parsed && parsed.toolSummaries.length > 0
          ? { toolSummaries: parsed.toolSummaries }
          : {}),
        ...(parsed?.thinkingSummary ? { thinkingSummary: parsed.thinkingSummary } : {}),
      })

      if (parsed && parsed.billedSteps.length > 0) {
        const isSubagent = item.depth > 0
        const safeRole = clampOptionalField(item.role, MAX_USAGE_ROLE_LENGTH)
        const safeTypeName = clampOptionalField(item.typeName, MAX_USAGE_TYPE_NAME_LENGTH)
        const safeModel = clampOptionalField(effectiveModel, MAX_USAGE_MODEL_LENGTH)
        const safeSteps = parsed.billedSteps.map((s) => {
          const clampedModel = clampOptionalField(s.model, MAX_USAGE_MODEL_LENGTH)
          return clampedModel !== s.model
            ? { ...s, ...(clampedModel ? { model: clampedModel } : { model: undefined }) }
            : s
        })
        conversationSteps.push({
          conversationId: item.conversationId,
          ...(item.parentConversationId ? { parentConversationId: item.parentConversationId } : {}),
          ...(safeRole ? { role: safeRole } : {}),
          ...(safeTypeName ? { typeName: safeTypeName } : {}),
          ...(safeModel ? { model: safeModel } : {}),
          isSubagent,
          steps: safeSteps,
        })

        for (const step of parsed.billedSteps) {
          totalInput += step.inputTokens
          totalCacheRead += step.cacheReadTokens
          totalOutput += step.outputTokens
          totalBilledSteps += 1

          const modelKey = (step.model ?? effectiveModel ?? 'unknown').slice(0, 128)
          const existingModel = byModel[modelKey] ?? {
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            billableTokens: 0,
            stepCount: 0,
          }
          existingModel.inputTokens += step.inputTokens
          existingModel.cacheReadTokens += step.cacheReadTokens
          existingModel.outputTokens += step.outputTokens
          existingModel.stepCount = (existingModel.stepCount ?? 0) + 1
          existingModel.billableTokens = computeBillableTokens({
            inputTokens: existingModel.inputTokens,
            cacheReadTokens: existingModel.cacheReadTokens,
            outputTokens: existingModel.outputTokens,
          })
          byModel[modelKey] = existingModel
        }
      }

      const allChildren: DiscoveredChildEdge[] = [
        ...(parsed ? parsed.children : []),
        ...(swarmChildren ?? []),
      ]
      if (allChildren.length > 0) {
        for (const child of allChildren) {
          if (!isSafeConversationId(child.conversationId)) {
            continue
          }
          if (visited.has(child.conversationId)) {
            continue
          }
          if (item.depth + 1 > maxDepth || visited.size >= maxNodes) {
            truncated = true
            continue
          }
          visited.add(child.conversationId)
          nextWave.push({
            conversationId: child.conversationId,
            parentConversationId: item.conversationId,
            depth: item.depth + 1,
            role: child.role || 'subagent',
            ...(child.typeName ? { typeName: child.typeName } : {}),
            ...(child.model ? { model: child.model } : {}),
          })
        }
      }
    }

    currentWave = nextWave
  }

  const subagentNodesCount = nodes.filter((n) => n.depth > 0).length
  const treeSummary =
    nodes.length > 0
      ? `共 ${nodes.length} 个协作节点（含 ${subagentNodesCount} 个子代理）`
      : undefined

  const idempotencyKey = options.projectId
    ? buildAgyTreeUsageIdempotencyKey(options.projectId, options.rootConversationId, conversationSteps)
    : null

  return {
    conversationSteps,
    totals: {
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      totalSteps: totalBilledSteps,
    },
    byModel,
    subagentRunsCount: subagentNodesCount,
    nextCursors,
    treeSnapshot: {
      rootConversationId: options.rootConversationId,
      totalNodes: nodes.length,
      truncated,
      nodes,
      ...(treeSummary ? { summary: treeSummary } : {}),
    },
    foundRootFile,
    idempotencyKey,
    hasRunningBillableStep,
  }
}

/**
 * Recursively snapshot baseline `step_index` cursors for an entire pre-existing `agy` conversation tree
 * so upgrading/restarting watch never retroactively bills historical steps in parent or child transcripts.
 */
export async function collectBaselineTreeCursors(
  options: CollectBaselineTreeCursorsOptions,
): Promise<Record<string, number>> {
  const existing = options.existingCursors ?? {}
  const result = await collectAgySubagentTreeUsage({
    rootConversationId: options.rootConversationId,
    cursors: existing,
    env: options.env,
    maxDepth: options.maxDepth,
    maxNodes: options.maxNodes,
    maxConcurrentReads: options.maxConcurrentReads,
    retryDelaysMs: options.retryDelaysMs ?? [0],
  })

  const merged: Record<string, number> = { ...existing }
  for (const [convId, cursor] of Object.entries(result.nextCursors)) {
    if (!Object.prototype.hasOwnProperty.call(merged, convId)) {
      merged[convId] = cursor
    }
  }
  return merged
}

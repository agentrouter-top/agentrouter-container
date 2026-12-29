// Recursive BFS `agy` subagent & `/swarm` tree traversal, cycle/bounds guards, and deterministic usage aggregation.
import { createHash } from 'node:crypto'
import type {
  ConversationUsageSteps,
  ModelUsageBreakdown,
} from '@agentrouter-top/container-protocol'
import { computeBillableTokens } from '@agentrouter-top/container-protocol'
import type { SubagentTreeSnapshotNode } from '../edge-filter.ts'
import { readSwarmMemberChildren } from './subagent-discovery.ts'
import { readAndParseTranscriptWithRetry } from './transcript-reader.ts'
import {
  DEFAULT_SUBAGENT_MAX_CONCURRENT_READS,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  DEFAULT_SUBAGENT_MAX_NODES,
  DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS,
  MAX_USAGE_MODEL_LENGTH,
  MAX_USAGE_ROLE_LENGTH,
  MAX_USAGE_TYPE_NAME_LENGTH,
  clampOptionalField,
  getAgyTranscriptPath,
  isSafeConversationId,
  type AgySubagentTreeUsageResult,
  type CollectAgySubagentTreeUsageOptions,
  type CollectBaselineTreeCursorsOptions,
  type DiscoveredChildEdge,
} from './types-and-paths.ts'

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
    return `agy:${projectId}:${rootConversationId}:${steps[0]!.stepIndex}-${steps[steps.length - 1]!.stepIndex}`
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

/**
 * Recursively traverse an `agy` root conversation and all nested subagent `transcript.jsonl` files.
 * - Full-graph (`0..N`) discovery ensures earlier-turn subagents are always rediscovered in later turns.
 * - Always probes `.system_generated/swarm/members.json` (with lock/partial-JSON retry and 0ms ENOENT fast-path)
 *   even when a parent `transcript.jsonl` is momentarily absent so active swarm workers are never dropped.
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
          return { item, foundFile: false, parsed: null, swarmChildren: [] as DiscoveredChildEdge[] }
        }
        const prevCursor = cursors[item.conversationId] ?? -1
        const [{ foundFile, parsed }, swarmChildren] = await Promise.all([
          readAndParseTranscriptWithRetry(transcriptPath, prevCursor, {
            retryDelaysMs,
            maxTranscriptBytes: options.maxTranscriptBytes,
          }),
          readSwarmMemberChildren(item.conversationId, options.env, { retryDelaysMs }),
        ])
        return { item, foundFile, parsed, swarmChildren }
      },
    )

    const nextWave: TraversalQueueItem[] = []

    for (const { item, foundFile, parsed, swarmChildren } of waveResults) {
      if (item.depth === 0) foundRootFile = foundFile
      if (
        parsed?.earliestRunningStepIndex !== null &&
        parsed?.earliestRunningStepIndex !== undefined
      ) {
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
          isSubagent: item.depth > 0,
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
        ...swarmChildren,
      ]
      for (const child of allChildren) {
        if (!isSafeConversationId(child.conversationId) || visited.has(child.conversationId)) {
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
    maxTranscriptBytes: options.maxTranscriptBytes,
  })

  const merged: Record<string, number> = { ...existing }
  for (const [convId, cursor] of Object.entries(result.nextCursors)) {
    if (!Object.prototype.hasOwnProperty.call(merged, convId)) {
      merged[convId] = cursor
    }
  }
  return merged
}

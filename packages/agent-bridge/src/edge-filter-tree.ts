// Edge-filtered, budget-enforced `subagent_tree` event builder extracted from `edge-filter.ts`
// to keep every module cleanly under the 800-line ceiling while preserving identical exports.
import type {
  CliStreamProfile,
  EventLane,
  SubagentTreeEventBody,
  SubagentTreeNode,
} from '@agentrouter-top/container-protocol'
import { sanitizeEdgeText, utf8JsonBytes, type TurnEdgeBudget } from './edge-filter.ts'

export interface SubagentTreeSnapshotNode {
  conversationId: string
  parentConversationId: string | null
  role: string
  typeName?: string
  model?: string
  depth: number
  status: 'running' | 'done' | 'error'
  stepCount: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  toolNames?: string[]
  toolSummaries?: string[]
  thinkingSummary?: string
}

export interface SubagentTreeSnapshot {
  rootConversationId: string
  totalNodes: number
  truncated: boolean
  nodes: SubagentTreeSnapshotNode[]
  summary?: string
}

/**
 * Build an edge-filtered, budget-enforced `subagent_tree` event body from a raw tree snapshot.
 * - Drops completely on L0 / L1 (`!profile.includeSubagentTree`)
 * - Applies `includeToolNames`, `includeToolSummaries`, `includeThinkingSummary` + `sanitizeEdgeText`
 * - Progressively prunes to fit `budget.remainingBytes`:
 *   (1) drop `thinkingSummary`, (2) drop `toolSummaries`, (3) drop `toolNames`,
 *   (4) drop tail nodes keeping root + shallowest nodes with `truncated: true`.
 */
export function buildFilteredSubagentTreeEvent(
  snapshot: SubagentTreeSnapshot,
  profile: CliStreamProfile,
  budget: TurnEdgeBudget,
  options: {
    waveId?: string
    lane?: EventLane
    secrets?: readonly string[]
    alreadyCheckedBudget?: boolean
  } = {},
): SubagentTreeEventBody | null {
  const secrets = options.secrets ?? []
  const rawTotalBytes = utf8JsonBytes(snapshot)

  if (!profile.includeSubagentTree) {
    budget.recordSaved(rawTotalBytes)
    return null
  }

  const mappedNodes: SubagentTreeNode[] = snapshot.nodes.map((node) => {
    const cleanRole = sanitizeEdgeText(node.role, { secrets, maxChars: 120 }) || 'agent'
    const cleanTypeName = node.typeName
      ? sanitizeEdgeText(node.typeName, { secrets, maxChars: 120 }) || undefined
      : undefined
    const cleanToolNames =
      profile.includeToolNames && node.toolNames && node.toolNames.length > 0
        ? node.toolNames
            .map((n) => sanitizeEdgeText(n, { secrets, maxChars: 128 }))
            .filter(Boolean)
            .slice(0, 64)
        : undefined
    const cleanToolSummaries =
      profile.includeToolSummaries && node.toolSummaries && node.toolSummaries.length > 0
        ? node.toolSummaries
            .map((s) => sanitizeEdgeText(s, { secrets, maxChars: 160 }))
            .filter(Boolean)
            .slice(0, 32)
        : undefined
    const cleanThinking =
      profile.includeThinkingSummary && node.thinkingSummary
        ? sanitizeEdgeText(node.thinkingSummary, { secrets, maxChars: 300 }) || undefined
        : undefined

    return {
      conversationId: node.conversationId,
      parentConversationId: node.parentConversationId ?? null,
      role: cleanRole,
      ...(cleanTypeName ? { typeName: cleanTypeName } : {}),
      ...(node.model ? { model: node.model.slice(0, 128) } : {}),
      depth: Math.max(0, Math.min(16, Math.floor(node.depth))),
      status: node.status,
      stepCount: Math.max(0, Math.floor(node.stepCount)),
      inputTokens: Math.max(0, Math.floor(node.inputTokens)),
      cacheReadTokens: Math.max(0, Math.floor(node.cacheReadTokens)),
      outputTokens: Math.max(0, Math.floor(node.outputTokens)),
      ...(cleanToolNames && cleanToolNames.length > 0 ? { toolNames: cleanToolNames } : {}),
      ...(cleanToolSummaries && cleanToolSummaries.length > 0
        ? { toolSummaries: cleanToolSummaries }
        : {}),
      ...(cleanThinking ? { thinkingSummary: cleanThinking } : {}),
    }
  })

  const cleanSummary = snapshot.summary
    ? sanitizeEdgeText(snapshot.summary, { secrets, maxChars: 1000 }) || undefined
    : undefined

  let candidate: SubagentTreeEventBody = {
    kind: 'subagent_tree',
    rootConversationId: snapshot.rootConversationId,
    tier: profile.tier,
    totalNodes: snapshot.totalNodes,
    truncated: snapshot.truncated,
    nodes: mappedNodes.slice(0, 128),
    ...(cleanSummary ? { summary: cleanSummary } : {}),
    ...(options.waveId ? { waveId: options.waveId } : {}),
    ...(options.lane ? { lane: options.lane } : {}),
  }

  const remaining = budget.remainingBytes
  const tryFit = (doc: SubagentTreeEventBody): SubagentTreeEventBody | null => {
    const bytes = utf8JsonBytes(doc)
    if (bytes > remaining) return null
    if (!budget.tryConsume(doc)) return null
    if (rawTotalBytes > bytes) budget.recordSaved(rawTotalBytes - bytes)
    return doc
  }

  const fit0 = tryFit(candidate)
  if (fit0) return fit0

  // Step 1: drop thinkingSummary
  candidate = {
    ...candidate,
    nodes: candidate.nodes.map(({ thinkingSummary: _t, ...rest }) => rest),
  }
  const fit1 = tryFit(candidate)
  if (fit1) return fit1

  // Step 2: drop toolSummaries
  candidate = {
    ...candidate,
    nodes: candidate.nodes.map(({ toolSummaries: _s, ...rest }) => rest),
  }
  const fit2 = tryFit(candidate)
  if (fit2) return fit2

  // Step 3: drop toolNames
  candidate = {
    ...candidate,
    nodes: candidate.nodes.map(({ toolNames: _n, ...rest }) => rest),
  }
  const fit3 = tryFit(candidate)
  if (fit3) return fit3

  // Step 4: keep root + shallowest nodes, drop tail nodes with truncated: true
  const shallowFirst = [...candidate.nodes].sort((a, b) => a.depth - b.depth)
  while (shallowFirst.length > 1) {
    shallowFirst.pop()
    const trimmed: SubagentTreeEventBody = {
      ...candidate,
      truncated: true,
      nodes: shallowFirst,
    }
    const fit4 = tryFit(trimmed)
    if (fit4) return fit4
  }

  // Even a single node + summary exceeded remainingBytes; try dropping summary once
  if (candidate.summary) {
    const { summary: _sum, ...noSummary } = candidate
    const minimal: SubagentTreeEventBody = {
      ...noSummary,
      truncated: shallowFirst.length < candidate.nodes.length || candidate.truncated,
      nodes: shallowFirst,
    }
    const fit5 = tryFit(minimal)
    if (fit5) return fit5
  }

  budget.recordSaved(rawTotalBytes)
  return null
}

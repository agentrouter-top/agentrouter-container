import type { PoolClient } from 'pg'
import {
  computeBillableTokens,
  type ModelUsageBreakdown,
  type UsageQuotaPolicy,
  type UsageReportStep,
} from '@agentrouter-top/container-protocol'

export interface ConversationStepInput {
  conversationId: string
  parentConversationId?: string
  role?: string
  typeName?: string
  model?: string
  isSubagent?: boolean
  steps: UsageReportStep[]
}

export interface UsageStepComputationInput {
  projectId: string
  lane?: string
  model?: string
  conversationId?: string
  inputTokens?: number
  cacheReadTokens?: number
  outputTokens?: number
  steps?: UsageReportStep[]
  conversationSteps?: ConversationStepInput[]
  subagentRunsCount?: number
  policy: UsageQuotaPolicy | null
}

export interface UsageStepComputationResult {
  deltaInput: number
  deltaCacheRead: number
  deltaOutput: number
  rootBillableTokens: number
  subagentBillableTokens: number
  appliedSteps: number
  stepFrom: number | null
  stepTo: number | null
  effectiveModel: string | null
  newSubagentRuns: number
  reportConversationId: string | null
  computedByModel: Record<string, ModelUsageBreakdown>
}

export async function computeAndAdvanceUsageStepDeltasTx(
  client: PoolClient,
  input: UsageStepComputationInput,
): Promise<UsageStepComputationResult> {
  const { projectId, policy } = input
  let deltaInput = 0
  let deltaCacheRead = 0
  let deltaOutput = 0
  let rootInput = 0
  let rootCacheRead = 0
  let rootOutput = 0
  let subInput = 0
  let subCacheRead = 0
  let subOutput = 0
  let appliedSteps = 0
  let stepFrom: number | null = null
  let stepTo: number | null = null
  let effectiveModel = input.model ?? null
  let newSubagentRuns = 0
  let reportConversationId: string | null = input.conversationId ?? null
  const computedByModel: Record<string, ModelUsageBreakdown> = {}

  const addStepToByModel = (modelName: string | null | undefined, s: UsageReportStep) => {
    if (!modelName) return
    const stepBillable = computeBillableTokens(
      {
        inputTokens: s.inputTokens,
        cacheReadTokens: s.cacheReadTokens,
        outputTokens: s.outputTokens,
      },
      policy
        ? {
            cacheReadWeightBps: policy.cacheReadWeightBps,
            outputWeightBps: policy.outputWeightBps,
          }
        : undefined,
    )
    const existing = computedByModel[modelName] ?? {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      billableTokens: 0,
      stepCount: 0,
    }
    existing.inputTokens += s.inputTokens
    existing.cacheReadTokens += s.cacheReadTokens
    existing.outputTokens += s.outputTokens
    existing.billableTokens = (existing.billableTokens ?? 0) + stepBillable
    existing.stepCount = (existing.stepCount ?? 0) + 1
    computedByModel[modelName] = existing
  }

  if (input.conversationSteps && input.conversationSteps.length > 0) {
    const convMap = new Map<
      string,
      {
        conversationId: string
        parentConversationId?: string
        role?: string
        typeName?: string
        model?: string
        isSubagent?: boolean
        stepsByIndex: Map<number, UsageReportStep>
      }
    >()
    for (const conv of input.conversationSteps) {
      let entry = convMap.get(conv.conversationId)
      if (!entry) {
        entry = {
          conversationId: conv.conversationId,
          parentConversationId: conv.parentConversationId,
          role: conv.role,
          typeName: conv.typeName,
          model: conv.model,
          isSubagent: conv.isSubagent,
          stepsByIndex: new Map<number, UsageReportStep>(),
        }
        convMap.set(conv.conversationId, entry)
      } else {
        entry.parentConversationId ??= conv.parentConversationId
        entry.role ??= conv.role
        entry.typeName ??= conv.typeName
        entry.model ??= conv.model
        if (conv.isSubagent !== undefined) {
          entry.isSubagent = Boolean(entry.isSubagent || conv.isSubagent)
        }
      }
      for (const s of conv.steps) {
        entry.stepsByIndex.set(s.stepIndex, s)
      }
    }

    // Deterministic sort by conversationId BEFORE locking project_usage_conversations FOR UPDATE
    const sortedConvs = [...convMap.values()].sort((a, b) =>
      a.conversationId.localeCompare(b.conversationId),
    )
    if (!reportConversationId && sortedConvs[0]) {
      reportConversationId = sortedConvs[0].conversationId
    }

    for (const conv of sortedConvs) {
      const isSubagent = conv.isSubagent ?? Boolean(conv.parentConversationId)
      const insertRes = await client.query(
        `INSERT INTO project_usage_conversations (
           project_id, conversation_id, lane, last_step_index,
           is_subagent, parent_conversation_id, role, type_name, updated_at
         ) VALUES ($1, $2, $3, -1, $4, $5, $6, $7, NOW())
         ON CONFLICT (project_id, conversation_id) DO NOTHING
         RETURNING conversation_id`,
        [
          projectId,
          conv.conversationId,
          input.lane ?? null,
          isSubagent,
          conv.parentConversationId ?? null,
          conv.role ?? null,
          conv.typeName ?? null,
        ],
      )
      if (insertRes.rows.length > 0 && isSubagent) {
        newSubagentRuns += 1
      }

      const convRes = await client.query(
        `SELECT last_step_index, is_subagent, lane FROM project_usage_conversations
         WHERE project_id = $1 AND conversation_id = $2
         FOR UPDATE`,
        [projectId, conv.conversationId],
      )
      const watermark = Number(convRes.rows[0]?.last_step_index ?? -1)
      const persistedIsSubagent = Boolean(convRes.rows[0]?.is_subagent)
      const effectiveIsSubagent = isSubagent || persistedIsSubagent
      const sortedSteps = [...conv.stepsByIndex.values()].sort(
        (a, b) => a.stepIndex - b.stepIndex,
      )
      const freshSteps = sortedSteps.filter((s) => s.stepIndex > watermark)

      for (const s of freshSteps) {
        deltaInput += s.inputTokens
        deltaCacheRead += s.cacheReadTokens
        deltaOutput += s.outputTokens
        if (effectiveIsSubagent) {
          subInput += s.inputTokens
          subCacheRead += s.cacheReadTokens
          subOutput += s.outputTokens
        } else {
          rootInput += s.inputTokens
          rootCacheRead += s.cacheReadTokens
          rootOutput += s.outputTokens
        }
        appliedSteps += 1
        const stepModel = s.model ?? conv.model ?? input.model ?? null
        if (stepModel) effectiveModel = stepModel
        addStepToByModel(stepModel, s)
      }

      if (freshSteps.length > 0) {
        const convFirst = freshSteps[0]!.stepIndex
        const convLast = freshSteps[freshSteps.length - 1]!.stepIndex
        if (stepFrom === null || convFirst < stepFrom) stepFrom = convFirst
        if (stepTo === null || convLast > stepTo) stepTo = convLast

        await client.query(
          `UPDATE project_usage_conversations
           SET last_step_index = $3,
               lane = COALESCE(lane, $4),
               is_subagent = project_usage_conversations.is_subagent OR $5,
               parent_conversation_id = COALESCE($6, project_usage_conversations.parent_conversation_id),
               role = COALESCE($7, project_usage_conversations.role),
               type_name = COALESCE($8, project_usage_conversations.type_name),
               updated_at = NOW()
           WHERE project_id = $1 AND conversation_id = $2`,
          [
            projectId,
            conv.conversationId,
            convLast,
            input.lane ?? null,
            effectiveIsSubagent,
            conv.parentConversationId ?? null,
            conv.role ?? null,
            conv.typeName ?? null,
          ],
        )
      }
    }
  } else if (input.steps && input.steps.length > 0) {
    const dedupedByStep = new Map<number, UsageReportStep>()
    for (const s of input.steps) {
      dedupedByStep.set(s.stepIndex, s)
    }
    const sortedSteps = [...dedupedByStep.values()].sort((a, b) => a.stepIndex - b.stepIndex)

    let watermark = -1
    let persistedIsSubagent = false
    if (input.conversationId) {
      await client.query(
        `INSERT INTO project_usage_conversations (
           project_id, conversation_id, lane, last_step_index, updated_at
         ) VALUES ($1, $2, $3, -1, NOW())
         ON CONFLICT (project_id, conversation_id) DO NOTHING`,
        [projectId, input.conversationId, input.lane ?? null],
      )
      const convRes = await client.query(
        `SELECT last_step_index, is_subagent, lane FROM project_usage_conversations
         WHERE project_id = $1 AND conversation_id = $2
         FOR UPDATE`,
        [projectId, input.conversationId],
      )
      watermark = Number(convRes.rows[0]?.last_step_index ?? -1)
      persistedIsSubagent = Boolean(convRes.rows[0]?.is_subagent)
    }

    const freshSteps = sortedSteps.filter((s) => s.stepIndex > watermark)
    for (const s of freshSteps) {
      deltaInput += s.inputTokens
      deltaCacheRead += s.cacheReadTokens
      deltaOutput += s.outputTokens
      if (persistedIsSubagent) {
        subInput += s.inputTokens
        subCacheRead += s.cacheReadTokens
        subOutput += s.outputTokens
      } else {
        rootInput += s.inputTokens
        rootCacheRead += s.cacheReadTokens
        rootOutput += s.outputTokens
      }
      appliedSteps += 1
      if (s.model) effectiveModel = s.model
      addStepToByModel(s.model ?? input.model ?? null, s)
    }
    if (freshSteps.length > 0) {
      stepFrom = freshSteps[0]!.stepIndex
      stepTo = freshSteps[freshSteps.length - 1]!.stepIndex
      if (input.conversationId) {
        await client.query(
          `UPDATE project_usage_conversations
           SET last_step_index = $3, lane = COALESCE(lane, $4), updated_at = NOW()
           WHERE project_id = $1 AND conversation_id = $2`,
          [projectId, input.conversationId, stepTo, input.lane ?? null],
        )
      }
    }
    if (input.subagentRunsCount && appliedSteps > 0) {
      newSubagentRuns = input.subagentRunsCount
    }
  } else {
    deltaInput = input.inputTokens ?? 0
    deltaCacheRead = input.cacheReadTokens ?? 0
    deltaOutput = input.outputTokens ?? 0
    rootInput = deltaInput
    rootCacheRead = deltaCacheRead
    rootOutput = deltaOutput
    newSubagentRuns = input.subagentRunsCount ?? 0
  }

  const weights = policy
    ? { cacheReadWeightBps: policy.cacheReadWeightBps, outputWeightBps: policy.outputWeightBps }
    : undefined
  const totalBillable = computeBillableTokens(
    { inputTokens: deltaInput, cacheReadTokens: deltaCacheRead, outputTokens: deltaOutput },
    weights,
  )
  const subagentBillableTokens =
    subInput > 0 || subCacheRead > 0 || subOutput > 0
      ? Math.min(
          totalBillable,
          computeBillableTokens(
            { inputTokens: subInput, cacheReadTokens: subCacheRead, outputTokens: subOutput },
            weights,
          ),
        )
      : 0
  const rootBillableTokens = Math.max(0, totalBillable - subagentBillableTokens)

  return {
    deltaInput,
    deltaCacheRead,
    deltaOutput,
    rootBillableTokens,
    subagentBillableTokens,
    appliedSteps,
    stepFrom,
    stepTo,
    effectiveModel,
    newSubagentRuns,
    reportConversationId,
    computedByModel,
  }
}

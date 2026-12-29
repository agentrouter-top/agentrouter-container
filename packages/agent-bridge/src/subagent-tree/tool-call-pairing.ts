// Tool-call summary recording and strict FIFO/ID subagent creation pairing for `agy` transcripts.
import {
  extractCreatedSubagentPayload,
  extractGenericStepText,
  summarizeToolCall,
  unwrapTranscriptArg,
} from './subagent-discovery.ts'
import {
  isSafeConversationId,
  type DiscoveredChildEdge,
  type PendingToolCall,
} from './types-and-paths.ts'

export function recordToolCalls(
  obj: Record<string, unknown>,
  toolNameSet: Set<string>,
  toolSummaryList: string[],
  pendingToolCalls: PendingToolCall[],
  byToolCallId: Map<string, PendingToolCall>,
): void {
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
}

export function pairGenericSubagentResult(
  obj: Record<string, unknown>,
  pendingToolCalls: PendingToolCall[],
  byToolCallId: Map<string, PendingToolCall>,
  discoveredChildrenMap: Map<string, DiscoveredChildEdge>,
): void {
  const stepType = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
  if (stepType !== 'GENERIC' && stepType !== 'TOOL_RESULT' && stepType !== '') return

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
    return
  }

  if (validCreated) {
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
    return
  }

  const explicitToolName = unwrapTranscriptArg(obj.tool_name ?? obj.name)
  const mentionsOtherTool =
    (explicitToolName !== undefined && explicitToolName !== 'invoke_subagent') ||
    (/\b(?:run_command|write_file|read_file|edit_file|search_web|send_message|container_[a-z_]+)\b/i.test(
      genericText,
    ) &&
      !/\binvoke_subagent\b/i.test(genericText))

  if (
    explicitToolName === 'invoke_subagent' ||
    (isStepError && /\binvoke_subagent\b/i.test(genericText))
  ) {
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

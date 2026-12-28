// Incremental JSONL transcript poller for both the primary conversation and active child subagents.
import { statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import {
  getAgyTranscriptPath,
  isSafeConversationId,
  unwrapTranscriptArg,
} from '../../subagent-tree.ts'
import { extractFileHintsFromToolOutput } from '../cli-stream-telemetry.ts'
import {
  type BackgroundTasksTracker,
  normalizeCliToolName,
  unwrapMcpToolCall,
} from '../live-process-telemetry.ts'
import { parseStreamToolArgs, type StreamJsonStepActivity } from '../runner-command.ts'
import type { BackgroundTaskState } from '../types.ts'
import {
  MAX_BOARD_READ_CHUNK_BYTES,
  MAX_CHILD_TRANSCRIPT_CHUNK_BYTES,
  MAX_LIVE_CHILD_TRANSCRIPTS,
  type ChildTranscriptCursor,
} from './types.ts'

export interface TranscriptPollHost {
  turnId: string
  knownFileNames: Map<string, string>
  bgTracker: BackgroundTasksTracker
  now: () => number
  getThoughtSeq: () => number
  hasAction: (actionKey: string) => boolean
  recordStreamActivity: (activity: StreamJsonStepActivity) => void
  settleTranscriptAction: (
    actionKey: string,
    rawOut: string,
    isFailed: boolean,
    nowMs: number,
  ) => void
  onBackgroundTasksChanged: (nowIso: string) => void
}

export interface LiveTranscriptPollerOptions {
  conversationId?: string | null
  resumeTranscriptFromEnd?: boolean
  appDataDir?: string
  env?: Record<string, string | undefined>
}

export class LiveTranscriptPoller {
  private readonly appDataDir?: string
  private readonly env?: Record<string, string | undefined>

  private conversationId: string | null
  private byteOffset = 0
  private partial = ''
  private readonly pendingActionIds: string[] = []
  private readonly seenToolKeys = new Set<string>()
  private readonly seenThoughtDigests = new Map<number, string>()
  private readonly childCursors = new Map<string, ChildTranscriptCursor>()

  constructor(options: LiveTranscriptPollerOptions) {
    this.appDataDir = options.appDataDir
    this.env = options.env
    this.conversationId = options.conversationId?.trim() || null
    if (
      options.resumeTranscriptFromEnd &&
      this.conversationId &&
      isSafeConversationId(this.conversationId)
    ) {
      try {
        const trPath = getAgyTranscriptPath(
          this.conversationId,
          this.appDataDir ? { AGY_APP_DATA_DIR: this.appDataDir } : this.env,
        )
        const st = statSync(trPath)
        if (st.isFile() && st.size > 0) {
          this.byteOffset = st.size
        }
      } catch {
        this.byteOffset = 0
      }
    }
  }

  hasConversationId(): boolean {
    return Boolean(this.conversationId)
  }

  setConversationId(convId: string | null | undefined): void {
    const clean = convId?.trim()
    if (!clean || !isSafeConversationId(clean)) return
    if (this.conversationId !== clean) {
      this.conversationId = clean
      this.byteOffset = 0
      this.partial = ''
    }
  }

  trackChildConversation(conversationId: string): void {
    if (
      isSafeConversationId(conversationId) &&
      !this.childCursors.has(conversationId) &&
      this.childCursors.size < MAX_LIVE_CHILD_TRANSCRIPTS
    ) {
      this.childCursors.set(conversationId, {
        conversationId,
        byteOffset: 0,
        partial: '',
        done: false,
      })
    }
  }

  async poll(host: TranscriptPollHost): Promise<number> {
    if (!this.conversationId) return 0
    let transcriptPath: string
    try {
      transcriptPath = getAgyTranscriptPath(
        this.conversationId,
        this.appDataDir ? { AGY_APP_DATA_DIR: this.appDataDir } : this.env,
      )
    } catch {
      return 0
    }

    let handle: Awaited<ReturnType<typeof open>> | null = null
    let chunkText = ''
    try {
      handle = await open(transcriptPath, 'r')
      const st = await handle.stat()
      if (st.size < this.byteOffset) {
        this.byteOffset = 0
        this.partial = ''
      }
      const remaining = st.size - this.byteOffset
      if (remaining > 0) {
        const toRead = Math.min(remaining, MAX_BOARD_READ_CHUNK_BYTES)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buf, 0, toRead, this.byteOffset)
        if (bytesRead > 0) {
          this.byteOffset += bytesRead
          chunkText = buf.subarray(0, bytesRead).toString('utf8')
        }
      }
    } catch {
      return this.pollChildSubagentTranscripts(host, host.now())
    } finally {
      await handle?.close().catch(() => {})
    }

    const nowMs = host.now()
    let detected = 0
    if (chunkText) {
      const combined = this.partial + chunkText
      const lines = combined.split(/\r?\n/)
      this.partial = lines.pop() ?? ''

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          continue
        }
        const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1
        const stepType = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
        const stepStatus = typeof obj.status === 'string' ? obj.status.toUpperCase() : ''
        const isDone =
          stepStatus === 'DONE' || stepStatus === 'COMPLETED' || stepStatus === 'SUCCESS'
        const isWaiting =
          stepStatus === 'WAITING' || stepStatus === 'PENDING' || stepStatus === 'QUEUED'
        const isFailed =
          stepStatus === 'ERROR' ||
          stepStatus === 'FAILED' ||
          stepStatus === 'FAILURE' ||
          obj.is_error === true ||
          (typeof obj.exit_code === 'number' && obj.exit_code !== 0)
        const rowModel =
          typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined

        // 1. Capture real PLANNER_RESPONSE thinking / thought / reasoning content from transcript.jsonl
        const rawThinking =
          typeof obj.thinking === 'string'
            ? obj.thinking
            : typeof obj.thought === 'string'
              ? obj.thought
              : typeof obj.reasoning === 'string'
                ? obj.reasoning
                : typeof obj.thinking_summary === 'string'
                  ? obj.thinking_summary
                  : ''
        if (rawThinking.trim()) {
          const digestKey = stepIdx >= 0 ? stepIdx : host.getThoughtSeq() + 10_000
          const digest = `${rawThinking.length}:${stepStatus}`
          if (this.seenThoughtDigests.get(digestKey) !== digest) {
            this.seenThoughtDigests.set(digestKey, digest)
            const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0
            host.recordStreamActivity({
              kind: 'thinking',
              thoughtText: rawThinking,
              thoughtDone: isDone || isFailed || hasToolCalls,
              ...(isFailed ? { failed: true } : {}),
              stepIndex: stepIdx >= 0 ? stepIdx : undefined,
              state: stepStatus || undefined,
              timestampMs: nowMs,
            })
            detected += 1
          }
        }

        // 2. Capture tool_calls with properly unwrapped JSON-quoted transcript args
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i]
          if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue
          const rec = tc as Record<string, unknown>
          const name = typeof rec.name === 'string' ? rec.name.trim() : ''
          if (!name) continue
          const tcId =
            typeof rec.id === 'string'
              ? rec.id.trim()
              : typeof rec.tool_call_id === 'string'
                ? rec.tool_call_id.trim()
                : `s${stepIdx}_i${i}`
          if (this.seenToolKeys.has(tcId)) continue
          this.seenToolKeys.add(tcId)
          const parsedArgs = parseStreamToolArgs(rec.args ?? rec.arguments)
          const unwrapped = unwrapMcpToolCall(name, parsedArgs)
          const deferUntilGeneric = stepType === 'PLANNER_RESPONSE' && !isFailed
          host.recordStreamActivity({
            kind: !deferUntilGeneric && (isDone || isFailed) ? 'tool_done' : 'tool_start',
            toolName: unwrapped.toolName,
            toolCallId: tcId,
            args: unwrapped.args,
            ...(isWaiting ? { waiting: true } : {}),
            ...(isFailed ? { failed: true } : {}),
            ...(rowModel ? { model: rowModel } : {}),
            stepIndex: stepIdx >= 0 ? stepIdx : undefined,
            state: stepStatus || undefined,
            timestampMs: nowMs,
          })
          const actionKey = `tc_${host.turnId}_${tcId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
          if (deferUntilGeneric) {
            this.pendingActionIds.push(actionKey)
          }
          detected += 1
        }

        // 3. Pair GENERIC / TOOL_RESULT transcript rows with pending actions for output hints & failure status
        if (stepType === 'GENERIC' || stepType === 'TOOL_RESULT') {
          const rawOut =
            typeof obj.content === 'string'
              ? obj.content
              : typeof obj.text === 'string'
                ? obj.text
                : typeof obj.output === 'string'
                  ? obj.output
                  : typeof obj.result === 'string'
                    ? obj.result
                    : ''
          const explicitTcId = unwrapTranscriptArg(
            obj.tool_call_id ?? obj.toolCallId ?? obj.call_id,
          )
          const explicitKey = explicitTcId
            ? `tc_${host.turnId}_${explicitTcId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
            : null

          let actionKey: string | undefined
          if (explicitKey && host.hasAction(explicitKey)) {
            actionKey = explicitKey
            const idx = this.pendingActionIds.indexOf(explicitKey)
            if (idx >= 0) this.pendingActionIds.splice(idx, 1)
          } else if (this.pendingActionIds.length > 0) {
            actionKey = this.pendingActionIds.shift()
          }

          if (actionKey) {
            host.settleTranscriptAction(actionKey, rawOut, isFailed, nowMs)
          } else if (rawOut) {
            extractFileHintsFromToolOutput(rawOut, host.knownFileNames)
          }
        }
      }
    }

    detected += await this.pollChildSubagentTranscripts(host, nowMs)
    return detected
  }

  private async pollChildSubagentTranscripts(
    host: TranscriptPollHost,
    nowMs: number,
  ): Promise<number> {
    if (this.childCursors.size === 0) return 0
    const nowIso = new Date(nowMs).toISOString()
    let updates = 0

    for (const cursor of this.childCursors.values()) {
      if (cursor.done) continue
      let trPath: string
      try {
        trPath = getAgyTranscriptPath(
          cursor.conversationId,
          this.appDataDir ? { AGY_APP_DATA_DIR: this.appDataDir } : this.env,
        )
      } catch {
        continue
      }

      let handle: Awaited<ReturnType<typeof open>> | null = null
      let chunk = ''
      try {
        handle = await open(trPath, 'r')
        const st = await handle.stat()
        if (st.size < cursor.byteOffset) {
          cursor.byteOffset = 0
          cursor.partial = ''
        }
        const remaining = st.size - cursor.byteOffset
        if (remaining > 0) {
          const toRead = Math.min(remaining, MAX_CHILD_TRANSCRIPT_CHUNK_BYTES)
          const buf = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buf, 0, toRead, cursor.byteOffset)
          if (bytesRead > 0) {
            cursor.byteOffset += bytesRead
            chunk = buf.subarray(0, bytesRead).toString('utf8')
          }
        }
      } catch {
        continue
      } finally {
        await handle?.close().catch(() => {})
      }

      if (!chunk) continue
      const combined = cursor.partial + chunk
      const lines = combined.split(/\r?\n/)
      cursor.partial = lines.pop() ?? ''

      let latestToolName: string | undefined
      let latestArgs: Record<string, unknown> | undefined
      let latestThinking = false
      let latestModel: string | undefined
      let latestState: BackgroundTaskState = 'running'

      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('{')) continue
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          continue
        }
        if (typeof obj.model === 'string' && obj.model.trim()) {
          latestModel = obj.model.trim()
        }
        const stUpper = typeof obj.status === 'string' ? obj.status.toUpperCase() : ''
        const typeUpper = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        if (toolCalls.length > 0) {
          const lastTc = toolCalls[toolCalls.length - 1]
          if (lastTc && typeof lastTc === 'object' && !Array.isArray(lastTc)) {
            const rec = lastTc as Record<string, unknown>
            if (typeof rec.name === 'string' && rec.name.trim()) {
              const unwrapped = unwrapMcpToolCall(
                rec.name.trim(),
                parseStreamToolArgs(rec.args ?? rec.arguments),
              )
              latestToolName = unwrapped.toolName
              latestArgs = unwrapped.args
            }
          }
          const normalizedChildTool = normalizeCliToolName(latestToolName)
          latestState =
            normalizedChildTool === 'swarm_wait' || normalizedChildTool === 'wait_subagent'
              ? 'waiting'
              : 'running'
        } else if (
          typeof obj.thinking === 'string' ||
          typeof obj.thought === 'string' ||
          typeof obj.reasoning === 'string'
        ) {
          latestThinking = true
          if (
            typeUpper === 'PLANNER_RESPONSE' &&
            stUpper === 'DONE' &&
            typeof obj.response === 'string' &&
            obj.response.trim()
          ) {
            latestState = 'done'
          }
        }
        if (
          typeUpper === 'RESULT' ||
          (typeUpper === 'PLANNER_RESPONSE' &&
            stUpper === 'DONE' &&
            toolCalls.length === 0 &&
            typeof obj.text === 'string' &&
            obj.text.trim().length > 0)
        ) {
          latestState = 'done'
          cursor.done = true
        }
      }

      if (latestToolName || latestThinking || latestState === 'done') {
        const updated = host.bgTracker.recordChildActivity({
          conversationId: cursor.conversationId,
          toolName: latestToolName,
          args: latestArgs,
          isThinking: latestThinking,
          state: latestState,
          model: latestModel,
          nowIso,
        })
        if (updated) updates += 1
      }
    }

    if (updates > 0) {
      host.onBackgroundTasksChanged(nowIso)
    }
    return updates
  }
}

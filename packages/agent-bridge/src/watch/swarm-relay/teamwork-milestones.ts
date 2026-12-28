// Teamwork-mode subagent milestone emitter and customer-safe tool call label translation.
import type { PostAgentEventInput } from '@agentrouter-top/container-protocol'
import {
  TurnEdgeBudget,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
  resolveCliStreamProfile,
  utf8JsonBytes,
} from '../../edge-filter.ts'
import {
  BackgroundTasksTracker,
  mapBackgroundTasksToStudioStatus,
  normalizeCliToolName,
  unwrapMcpToolCall,
} from '../live-process-telemetry.ts'
import { formatSwarmAgentLabel, sanitizeSwarmPostText, stableHash } from './post-sanitizer.ts'
import {
  MAX_ROSTER_MEMBERS,
  type EmitTeamworkSubagentMilestonesOptions,
  type SwarmBoardPost,
  type SwarmBoardPostTag,
  type SwarmBoardRelayEvent,
  type SwarmRosterMember,
} from './types.ts'

/**
 * Lightweight Teamwork-mode subagent milestone emitter:
 * Translates active/completed subagent nodes onto the same unified team-event stream
 * with strict deduplication, edge sanitization, and `cliStreamProfile` byte-budget enforcement.
 */
export async function emitTeamworkSubagentMilestones(
  options: EmitTeamworkSubagentMilestonesOptions,
): Promise<{ emitted: number; suppressed: number }> {
  const profile = options.cliStreamProfile ?? resolveCliStreamProfile(null)
  const budget = options.turnBudget ?? new TurnEdgeBudget(profile.maxPayloadBytesPerTurn)
  const secrets = options.secrets ?? []
  const maxMilestones = Math.max(1, options.maxMilestones ?? 6)
  const emittedKeys = options.emittedKeys ?? new Set<string>()

  if (profile.tier === 'L0') {
    budget.recordSaved(utf8JsonBytes(options.snapshot))
    return { emitted: 0, suppressed: options.snapshot.nodes.length }
  }

  const childNodes = options.snapshot.nodes.filter((n) => n.depth > 0)
  if (childNodes.length === 0) {
    return { emitted: 0, suppressed: 0 }
  }

  const rosterSnapshot: SwarmRosterMember[] = options.snapshot.nodes
    .slice(0, MAX_ROSTER_MEMBERS)
    .map((n) => ({
      name: n.role || n.conversationId.slice(0, 12),
      label: formatSwarmAgentLabel(n.role, options.specialists),
      state: n.status === 'done' ? 'done' : n.status === 'error' ? 'error' : 'working',
      role: formatSwarmAgentLabel(n.role, options.specialists),
    }))

  let emitted = 0
  let suppressed = 0
  let seqCounter = 1
  const nowIso = new Date().toISOString()

  for (const node of childNodes.slice(0, maxMilestones)) {
    const dedupeKey = `${node.conversationId}:${node.status}`
    if (emittedKeys.has(dedupeKey)) continue

    const label = formatSwarmAgentLabel(node.role, options.specialists)
    const rawDetail =
      node.thinkingSummary ||
      (node.toolSummaries && node.toolSummaries[node.toolSummaries.length - 1]) ||
      ''
    const cleanDetail = sanitizeSwarmPostText(rawDetail, {
      maxChars: 160,
      secrets,
      specialists: options.specialists,
    })
    const statusText =
      node.status === 'done'
        ? cleanDetail
          ? `${label} 已完成子任务：${cleanDetail}`
          : `${label} 已完成协同子任务`
        : node.status === 'error'
          ? `${label} 处理遇到异常，正在交由主控协调`
          : cleanDetail
            ? `${label} 正在推进：${cleanDetail}`
            : `${label} 正在并行处理子任务`

    const tag: SwarmBoardPostTag = node.status === 'done' ? 'done' : 'update'
    const post: SwarmBoardPost = {
      seq: seqCounter,
      fromAgent: node.role.slice(0, 64) || 'worker',
      fromLabel: label,
      toAgents: node.status === 'done' ? ['coordinator'] : [],
      toLabels: node.status === 'done' ? ['项目总控'] : [],
      tag,
      summary: statusText,
      timestamp: nowIso,
      rosterSnapshot,
      threadsSnapshot: [],
    }
    seqCounter += 1

    let sent = false
    if (typeof options.client.postTeamEvent === 'function') {
      const relayEvent: SwarmBoardRelayEvent = {
        kind: 'swarm_board_post',
        projectId: options.projectId,
        swarmId: options.snapshot.rootConversationId,
        collaborationMode: 'teamwork',
        post,
      }
      if (budget.tryConsume(relayEvent)) {
        await Promise.resolve(options.client.postTeamEvent(options.projectId, relayEvent)).catch(
          () => {},
        )
        sent = true
      }
    } else if (typeof options.client.postEvent === 'function') {
      const eventInput: PostAgentEventInput = {
        idempotencyKey: `tw:sub:${options.projectId}:${node.conversationId.slice(0, 32)}:${node.status}`,
        actor: {
          name: label.slice(0, 120),
          agentRole: (node.role || 'worker').slice(0, 64),
          agentLabel: label.slice(0, 120),
        },
        payload: {
          kind: 'team_activity',
          agentRole: (node.role || 'worker').slice(0, 64),
          agentLabel: label.slice(0, 120),
          status: node.status === 'done' ? 'done' : node.status === 'error' ? 'error' : 'working',
          taskType: 'teamwork_milestone',
          summary: statusText.slice(0, 2000),
          ...(node.status === 'done' ? { progress: 100 } : {}),
          lane: 'worker',
        },
      }
      const filtered = filterOutboundTurnEvent(eventInput, profile, budget, { secrets })
      if (filtered) {
        await options.client.postEvent(options.projectId, filtered).catch(() => {})
        sent = true
      }
    }

    if (sent) {
      emittedKeys.add(dedupeKey)
      emitted += 1
    } else {
      suppressed += 1
    }
  }

  // Emit honest multi-primitive background_tasks snapshot only when new subagent state was observed
  if (emitted > 0) {
    const bgTracker = new BackgroundTasksTracker()
    bgTracker.recordSubagentTreeSnapshot(options.snapshot, {
      nowIso,
      specialists: options.specialists,
    })
    const bgEvent = bgTracker.buildEventIfChanged(
      options.projectId,
      options.snapshot.rootConversationId.slice(0, 64),
      nowIso,
      true,
    )
    if (bgEvent) {
      const bgDedupeKey = `bg:${stableHash(
        JSON.stringify(bgEvent.tasks.map((t) => [t.taskId, t.primitive, t.state, t.actionVerb])),
      )}`
      if (!emittedKeys.has(bgDedupeKey)) {
        emittedKeys.add(bgDedupeKey)
        if (typeof options.client.postTeamEvent === 'function') {
          if (budget.tryConsume(bgEvent)) {
            await Promise.resolve(options.client.postTeamEvent(options.projectId, bgEvent)).catch(
              () => {},
            )
          }
        } else if (typeof options.client.updateStudioStatus === 'function') {
          const mappedStatus = mapBackgroundTasksToStudioStatus(bgEvent)
          const filteredStatus = filterStudioStatusUpdate(mappedStatus, profile, budget, { secrets })
          if (filteredStatus) {
            await options.client.updateStudioStatus(options.projectId, filteredStatus).catch(
              () => {},
            )
          }
        }
      }
    }
  }

  return { emitted, suppressed }
}

/**
 * Translate a raw internal CLI/MCP tool call into crisp, customer-safe business Chinese.
 * NEVER exposes raw file paths, tokens, or internal tool names.
 */
export function translateToolCallToCustomerLabel(
  toolName: string | null | undefined,
  rawArgs?: Record<string, unknown>,
): string {
  const unwrapped = unwrapMcpToolCall(toolName, rawArgs)
  const args = unwrapped.args
  const raw = normalizeCliToolName(unwrapped.toolName)
  if (!raw) return '正在推进专项处理步骤…'

  const pathHint = String(args?.Path ?? args?.path ?? args?.file ?? '').toLowerCase()
  const hasQueryFilter = Boolean(args?.query || args?.folder || args?.extensions)

  if (raw === 'container_space_list') {
    return hasQueryFilter ? '正在检索相关资料目录…' : '正在盘点项目目录…'
  }
  if (raw === 'container_space_read') return '正在研读目标资料…'
  if (raw === 'container_space_fetch_local') return '正在提取目标文档…'
  if (raw === 'container_space_write' || raw === 'container_space_patch') {
    return '正在更新工程模块…'
  }
  if (raw === 'container_space_promote') return '正在归档共享资产…'
  if (raw === 'container_list_annotations') return '正在查阅文档批注…'
  if (raw === 'container_resolve_annotations') return '正在回写批注处理结果…'
  if (raw === 'container_post_card') return '正在生成交互卡片…'
  if (raw === 'container_post_message') return '正在整理回复内容…'
  if (raw === 'container_publish_deliverables') return '正在汇总发布正式成果…'
  if (raw === 'container_propose_vault') return '正在整理可复用企业资产…'
  if (raw === 'container_dispatch_specialist') return '已派出后台专才并行处理…'
  if (raw === 'container_get_events') return '正在回顾项目沟通上下文…'
  if (raw === 'container_post_team_event') return '正在同步团队协作进度…'
  if (raw === 'container_canvas_focus') return '正在定位左侧文档预览…'
  if (raw === 'container_report_feedback') return '正在提交改进反馈…'
  if (raw === 'container_read_platform_thread') return '正在核对平台支持进度…'
  if (raw === 'container_reply_platform_thread' || raw === 'container_emit_signal') {
    return '正在同步平台支持信息…'
  }
  if (raw === 'send_message' || raw === 'message_subagent') return '正在联络后台专才…'
  if (
    raw === 'swarm_wait' ||
    raw === 'wait_subagent' ||
    raw === 'wait_for_subagent' ||
    raw === 'await_subagent' ||
    raw === 'container_wait_reply'
  ) {
    return '正在等待专才回执…'
  }
  if (raw === 'schedule' || raw === 'cron') return '正在执行定时巡检…'
  if (raw === 'manage_task') {
    const act = String(args?.Action ?? args?.action ?? '').toLowerCase()
    if (act === 'send_input') return '正在联络后台专才…'
    if (act === 'status' || act === 'list') return '正在检查后台任务进度…'
    return '正在管理后台任务…'
  }

  if (raw === 'read_file' || raw === 'view_file') {
    if (pathHint.includes('.agents/skills') || pathHint.includes('skill.md')) {
      return '正在调取行业方法论…'
    }
    if (pathHint.includes('agents.md')) {
      return '正在加载项目协作规范…'
    }
    return '正在查阅参考文稿…'
  }
  if (raw === 'write_file' || raw === 'edit_file' || raw === 'replace_file_content') {
    return '正在编写与修订文档内容…'
  }
  if (raw === 'invoke_subagent' || raw === 'teamwork') {
    return '已派出后台专才并行处理…'
  }
  if (raw === 'swarm' || raw === 'post_message' || raw === 'read_board') {
    return '专家团成员正在同步意见…'
  }
  if (raw === 'search_web' || raw === 'web_search') {
    return '正在核查外部行业参考信息…'
  }
  if (raw === 'run_command' || raw === 'bash' || raw === 'shell') {
    return '正在执行文档解析与校验…'
  }
  return '正在推进专项处理步骤…'
}

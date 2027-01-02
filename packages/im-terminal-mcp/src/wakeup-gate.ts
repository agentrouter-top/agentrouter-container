// Anti-echo-storm wake-up gate.
// Separates 0-token background sync reception from actionable Agent wake-up decisions.
import {
  DEFAULT_ALERT_TYPES,
  DEFAULT_RESULT_TYPES,
  DEFAULT_TASK_TYPES,
  DEFAULT_WAKING_ALERT_SEVERITIES,
} from './identity.ts'
import type { MatrixEvent, MatrixMentions, WakeupDecision } from './types.ts'

export interface WakeupGateContext {
  selfUserId: string
  handledEventIds?: ReadonlySet<string>
  directRoomIds?: ReadonlySet<string>
  roomId?: string
  subscribedAlertTypes?: ReadonlySet<string>
  taskEventTypes?: ReadonlySet<string>
  resultEventTypes?: ReadonlySet<string>
  authorizedTaskSenders?: ReadonlySet<string>
  /** When true (default), alerts with `content.state === "recovered"` do not wake the agent. */
  ignoreRecoveredAlerts?: boolean
  /** When true (default), alerts with `content.env === "dev"` do not wake the agent. */
  ignoreDevAlerts?: boolean
  /**
   * Allowed alert severities (case-insensitive, default `CRITICAL`, `HIGH`).
   * Pass `null` or an empty set to allow alerts of any severity (including omitted severity).
   */
  wakingAlertSeverities?: ReadonlySet<string> | null
}

/**
 * Extract all room IDs listed in a Matrix `m.direct` account_data content object
 * (`Record<userId, string[]>`).
 */
export function extractDirectRoomIds(content: unknown): Set<string> {
  const ids = new Set<string>()
  if (!content || typeof content !== 'object' || Array.isArray(content)) return ids
  for (const roomList of Object.values(content as Record<string, unknown>)) {
    if (!Array.isArray(roomList)) continue
    for (const roomId of roomList) {
      if (typeof roomId === 'string' && roomId.trim().length > 0) {
        ids.add(roomId.trim())
      }
    }
  }
  return ids
}

/**
 * Extract direct room IDs from `/sync` `account_data.events`.
 * Returns `null` when no `m.direct` event is present so incremental syncs preserve
 * previously cached `directRoomIds`.
 */
export function extractDirectRoomIdsFromAccountData(
  events?: ReadonlyArray<{ type: string; content?: Record<string, unknown> }>,
): Set<string> | null {
  if (!Array.isArray(events) || events.length === 0) return null
  let latestDirect: Record<string, unknown> | undefined
  let found = false
  for (const ev of events) {
    if (ev && ev.type === 'm.direct') {
      found = true
      latestDirect = ev.content
    }
  }
  return found ? extractDirectRoomIds(latestDirect) : null
}

function matchesTarget(target: unknown, selfUserId: string): boolean {
  if (typeof target === 'string') return target === selfUserId
  if (Array.isArray(target)) return target.some((item) => item === selfUserId)
  return false
}

function hasExplicitTarget(content: Record<string, unknown>): boolean {
  return content.to !== undefined && content.to !== null
}

function hasExplicitMention(content: Record<string, unknown>, selfUserId: string): boolean {
  const mentions = content['m.mentions'] as MatrixMentions | undefined
  if (!mentions || typeof mentions !== 'object') return false
  return Array.isArray(mentions.user_ids) && mentions.user_ids.includes(selfUserId)
}

function isResultEventType(eventType: string, resultTypes: ReadonlySet<string>): boolean {
  if (resultTypes.has(eventType)) return true
  for (const base of resultTypes) {
    if (eventType.startsWith(`${base}.`)) return true
  }
  return false
}

/**
 * Decide whether a received Matrix event should wake an Agent for execution.
 *
 * Rules (evaluated in strict order):
 * 1. Events sent by our own Matrix user_id (any device) -> actionable: false
 * 2. Events already marked handled for our user_id -> actionable: false
 * 3. Execution result events (e.g. top.agentrouter.result / top.agentrouter.result.*) -> actionable: false
 * 4. Structured task events (e.g. top.agentrouter.task) targeted at selfUserId -> actionable: true
 *    (subject to optional authorizedTaskSenders allowlist)
 * 5. Subscribed alert event types (e.g. top.agentrouter.alert):
 *    - reject alerts explicitly addressed to another user_id via content.to
 *    - reject `state === "recovered"` when `ignoreRecoveredAlerts` is true (default)
 *    - reject `env === "dev"` when `ignoreDevAlerts` is true (default)
 *    - require `severity` in `wakingAlertSeverities` (default CRITICAL/HIGH) when non-empty
 * 6. Explicit Matrix standard mention (content["m.mentions"].user_ids includes selfUserId) -> actionable: true
 * 7. Plain `m.room.message` in an `m.direct` 1:1 room (directRoomIds contains room_id) -> actionable: true
 * 8. All other events (normal group chat, ordinary replies, state events) -> actionable: false
 */
export function evaluateWakeupGate(event: MatrixEvent, ctx: WakeupGateContext): WakeupDecision {
  const content = event.content && typeof event.content === 'object' ? event.content : {}
  const taskTypes = ctx.taskEventTypes ?? new Set(DEFAULT_TASK_TYPES)
  const alertTypes = ctx.subscribedAlertTypes ?? new Set(DEFAULT_ALERT_TYPES)
  const resultTypes = ctx.resultEventTypes ?? new Set(DEFAULT_RESULT_TYPES)
  const ignoreRecovered = ctx.ignoreRecoveredAlerts !== false
  const ignoreDev = ctx.ignoreDevAlerts !== false
  const severities =
    ctx.wakingAlertSeverities === undefined
      ? new Set(DEFAULT_WAKING_ALERT_SEVERITIES)
      : ctx.wakingAlertSeverities && ctx.wakingAlertSeverities.size > 0
        ? new Set([...ctx.wakingAlertSeverities].map((s) => s.trim().toUpperCase()).filter(Boolean))
        : null

  // 1. Self-echo suppression across all devices of the same Matrix user_id.
  if (event.sender === ctx.selfUserId) {
    return { actionable: false, reason: 'self_sender', alreadyHandled: false }
  }

  // 2. Deduplicate already handled events for this Matrix user_id.
  if (event.event_id && ctx.handledEventIds?.has(event.event_id)) {
    return { actionable: false, reason: 'already_handled', alreadyHandled: true }
  }

  // 3. Result events never trigger cascading Agent wake-ups.
  if (isResultEventType(event.type, resultTypes)) {
    return { actionable: false, reason: 'result_event', alreadyHandled: false }
  }

  // 4. Structured task events addressed to this user_id.
  if (taskTypes.has(event.type)) {
    if (!matchesTarget(content.to, ctx.selfUserId)) {
      return { actionable: false, reason: 'task_for_other', alreadyHandled: false }
    }
    if (ctx.authorizedTaskSenders && ctx.authorizedTaskSenders.size > 0 && !ctx.authorizedTaskSenders.has(event.sender)) {
      return { actionable: false, reason: 'unauthorized_task_sender', alreadyHandled: false }
    }
    return { actionable: true, reason: 'targeted_task', alreadyHandled: false }
  }

  // 5. Subscribed alert event types with unified noise-reduction filters.
  if (alertTypes.has(event.type)) {
    if (hasExplicitTarget(content) && !matchesTarget(content.to, ctx.selfUserId)) {
      return { actionable: false, reason: 'alert_for_other', alreadyHandled: false }
    }
    if (ignoreRecovered) {
      const alertState = typeof content.state === 'string' ? content.state.trim().toLowerCase() : ''
      if (alertState === 'recovered') {
        return { actionable: false, reason: 'alert_recovered', alreadyHandled: false }
      }
    }
    if (ignoreDev) {
      const alertEnv = typeof content.env === 'string' ? content.env.trim().toLowerCase() : ''
      if (alertEnv === 'dev') {
        return { actionable: false, reason: 'alert_dev_env', alreadyHandled: false }
      }
    }
    if (severities && severities.size > 0) {
      const alertSeverity = typeof content.severity === 'string' ? content.severity.trim().toUpperCase() : ''
      if (!severities.has(alertSeverity)) {
        return { actionable: false, reason: 'alert_non_waking_severity', alreadyHandled: false }
      }
    }
    return { actionable: true, reason: 'subscribed_alert', alreadyHandled: false }
  }

  // 6. Standard Matrix explicit @ mention via content["m.mentions"].user_ids.
  if (hasExplicitMention(content, ctx.selfUserId)) {
    return { actionable: true, reason: 'explicit_mention', alreadyHandled: false }
  }

  // 7. 1:1 direct messages (`m.direct`) wake on peer `m.room.message` without requiring an explicit @mention.
  const effectiveRoomId = event.room_id ?? ctx.roomId
  if (event.type === 'm.room.message' && effectiveRoomId && ctx.directRoomIds?.has(effectiveRoomId)) {
    return { actionable: true, reason: 'direct_message', alreadyHandled: false }
  }

  // 8. Plain group messages, normal replies, and other events do not wake execution.
  return { actionable: false, reason: 'non_actionable_event', alreadyHandled: false }
}

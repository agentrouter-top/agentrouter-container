// Core types for the generic Matrix Client-Server API v3 terminal.

export interface TerminalConfig {
  homeserver: string
  accessToken: string
  userId?: string
  deviceId?: string
  stateFile?: string
  stateDir?: string
  subscribedAlertTypes: string[]
  taskEventTypes: string[]
  resultEventTypes: string[]
  authorizedTaskSenders?: string[]
  source: string
}

export type TerminalConfigResult =
  | { configured: true; config: TerminalConfig }
  | { configured: false; reason: string; hint: string }

export interface ResolvedIdentity {
  homeserver: string
  userId: string
  deviceId: string
}

export interface PublicTerminalIdentity {
  connected: boolean
  configured: boolean
  homeserver: string | null
  userId: string | null
  deviceId: string | null
  nextBatch: string | null
  stateFile: string | null
  reason?: string
  hint?: string
}

export interface MatrixMentions {
  user_ids?: string[]
  room?: boolean
}

export interface MatrixEvent {
  event_id: string
  type: string
  sender: string
  origin_server_ts?: number
  content: Record<string, unknown>
  state_key?: string
  room_id?: string
  unsigned?: Record<string, unknown>
}

export interface MatrixWhoAmIResponse {
  user_id: string
  device_id?: string
  is_guest?: boolean
}

export interface MatrixTimeline {
  events?: MatrixEvent[]
  limited?: boolean
  prev_batch?: string
}

export interface MatrixJoinedRoomSync {
  state?: { events?: MatrixEvent[] }
  timeline?: MatrixTimeline
  summary?: {
    'm.joined_member_count'?: number
    'm.invited_member_count'?: number
  }
}

export interface MatrixInvitedRoomSync {
  invite_state?: { events?: MatrixEvent[] }
}

export interface MatrixAccountDataEvent {
  type: string
  content: Record<string, unknown>
}

export interface MatrixSyncResponse {
  next_batch: string
  account_data?: {
    events?: MatrixAccountDataEvent[]
  }
  rooms?: {
    join?: Record<string, MatrixJoinedRoomSync>
    invite?: Record<string, MatrixInvitedRoomSync>
    leave?: Record<string, unknown>
  }
}

export interface MatrixMessagesResponse {
  start?: string
  end?: string
  chunk: MatrixEvent[]
  state?: MatrixEvent[]
}

export interface MatrixJoinedMembersResponse {
  joined: Record<string, { display_name?: string | null; avatar_url?: string | null }>
}

export type WakeupReason =
  | 'self_sender'
  | 'already_handled'
  | 'result_event'
  | 'targeted_task'
  | 'task_for_other'
  | 'unauthorized_task_sender'
  | 'subscribed_alert'
  | 'alert_for_other'
  | 'explicit_mention'
  | 'direct_message'
  | 'non_actionable_event'

export interface WakeupDecision {
  actionable: boolean
  reason: WakeupReason
  alreadyHandled: boolean
}

export interface SanitizedRoomEvent {
  eventId: string
  roomId: string
  type: string
  sender: string
  originServerTs: number | null
  content: Record<string, unknown>
  untrusted: true
  wakeup: WakeupDecision
}

export interface RoomInviteSummary {
  roomId: string
  name: string | null
  isSpace: boolean
  inviter: string | null
}

export interface RoomMemberSummary {
  userId: string
  displayName: string | null
}

export interface RoomSummary {
  roomId: string
  name: string | null
  topic: string | null
  canonicalAlias: string | null
  isSpace: boolean
  isDirect?: boolean
  childRoomIds: string[]
  memberCount: number | null
  members?: RoomMemberSummary[]
}

export interface BackfilledRoomInfo {
  roomId: string
  backfilledCount: number
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  execute: (args: unknown) => Promise<unknown>
}

// Six orthogonal MCP tool definitions for the generic Matrix Client-Server API v3 terminal:
//   1. im_whoami
//   2. im_rooms
//   3. im_read
//   4. im_send
//   5. im_room_manage
//   6. im_wait
import type { ImTerminalRuntime } from './runtime.ts'
import type { McpToolDefinition } from './types.ts'

function asObject(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  return args as Record<string, unknown>
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing or invalid required parameter "${fieldName}" (expected non-empty string).`)
  }
  return value.trim()
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

function optionalRawStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map((item) => (typeof item === 'string' ? item : ''))
}

export function createImTerminalTools(runtime: ImTerminalRuntime): McpToolDefinition[] {
  return [
    {
      name: 'im_whoami',
      description:
        'Verify the active Matrix terminal identity (homeserver, userId, deviceId, sync cursor state) without exposing access tokens.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      execute: async () => runtime.whoami(),
    },
    {
      name: 'im_rooms',
      description:
        'List joined Matrix spaces (m.space), rooms, member summaries, and pending invitations without advancing the /sync cursor.',
      inputSchema: {
        type: 'object',
        properties: {
          includeMembers: {
            type: 'boolean',
            description: 'Whether to include joined member lists per room (default: true).',
          },
        },
        additionalProperties: false,
      },
      execute: async (rawArgs) => {
        const args = asObject(rawArgs)
        return runtime.listRooms({
          includeMembers: typeof args.includeMembers === 'boolean' ? args.includeMembers : true,
        })
      },
    },
    {
      name: 'im_read',
      description:
        'Read or paginate historical messages and custom JSON events from a Matrix room (or #alias). Returns sanitized untrusted events annotated with wakeup decisions.',
      inputSchema: {
        type: 'object',
        required: ['roomId'],
        properties: {
          roomId: {
            type: 'string',
            description: 'Matrix room ID (!id:server), room alias (#alias:server), or configured topology shortcut.',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of events to fetch in this page (default: 50).',
          },
          from: {
            type: 'string',
            description: 'Optional pagination token (start/end from a previous im_read call).',
          },
          dir: {
            type: 'string',
            enum: ['b', 'f'],
            description: 'Pagination direction: "b" (backwards from latest/from, default) or "f" (forwards).',
          },
          eventTypes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of Matrix event types to include (e.g. ["m.room.message", "top.agentrouter.task"]).',
          },
        },
        additionalProperties: false,
      },
      execute: async (rawArgs) => {
        const args = asObject(rawArgs)
        const dir = args.dir === 'f' ? 'f' : 'b'
        return runtime.readRoom({
          roomId: requireNonEmptyString(args.roomId, 'roomId'),
          limit: typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined,
          from: optionalString(args.from),
          dir,
          eventTypes: optionalStringArray(args.eventTypes),
        })
      },
    },
    {
      name: 'im_send',
      description:
        'Send a standard Matrix message (m.room.message), ordered multi-message queue (`messages`), or custom structured JSON event with idempotent txnId and optional Pre-send Freshness Guard (`expectedLatestEventId`).',
      inputSchema: {
        type: 'object',
        required: ['roomId'],
        properties: {
          roomId: {
            type: 'string',
            description: 'Matrix room ID (!id:server), room alias (#alias:server), or configured topology shortcut.',
          },
          body: {
            type: 'string',
            description: 'Single message text body (required for default m.room.message unless "messages" is provided).',
          },
          messages: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Ordered multi-message segments sent sequentially with deterministic txnIds (`${baseTxnId}-p${i}`) and per-segment freshness guard checks.',
          },
          segmentDelayMs: {
            type: 'number',
            description: 'Delay in milliseconds between queued segments when "messages" is used (default: 800).',
          },
          expectedLatestEventId: {
            type: 'string',
            description:
              'Pre-send Freshness Guard baseline event_id. Aborts with stale_conversation (or interrupted mid-queue) if any peer message arrived after it, without advancing /sync cursor.',
          },
          force: {
            type: 'boolean',
            description: 'Bypass Pre-send Freshness Guard checks when true (default: false).',
          },
          msgtype: {
            type: 'string',
            enum: ['m.text', 'm.notice'],
            description: 'Message type when eventType is m.room.message (default: "m.text").',
          },
          mentions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Explicit Matrix user IDs to place in content["m.mentions"].user_ids.',
          },
          eventType: {
            type: 'string',
            description: 'Matrix event type (default: "m.room.message"; e.g. "top.agentrouter.task" or "top.agentrouter.result").',
          },
          content: {
            type: 'object',
            description: 'Custom JSON event content object (used for custom eventType or additional message fields).',
          },
          txnId: {
            type: 'string',
            description: 'Optional idempotent transaction ID (or base txnId for queued "messages") for Matrix PUT /send/{eventType}/{txnId}.',
          },
          replyToEventId: {
            type: 'string',
            description: 'Optional event_id to reference via m.relates_to.m.in_reply_to.',
          },
          ackEventId: {
            type: 'string',
            description: 'Optional incoming event_id to mark as handled for this user_id in the local cursor state.',
          },
        },
        additionalProperties: false,
      },
      execute: async (rawArgs) => {
        const args = asObject(rawArgs)
        const contentObj =
          args.content && typeof args.content === 'object' && !Array.isArray(args.content)
            ? (args.content as Record<string, unknown>)
            : undefined
        const msgtype = args.msgtype === 'm.notice' ? 'm.notice' : args.msgtype === 'm.text' ? 'm.text' : undefined
        return runtime.sendEvent({
          roomId: requireNonEmptyString(args.roomId, 'roomId'),
          body: typeof args.body === 'string' ? args.body : undefined,
          messages: optionalRawStringArray(args.messages),
          segmentDelayMs:
            typeof args.segmentDelayMs === 'number' && Number.isFinite(args.segmentDelayMs)
              ? args.segmentDelayMs
              : undefined,
          expectedLatestEventId: optionalString(args.expectedLatestEventId),
          force: typeof args.force === 'boolean' ? args.force : undefined,
          msgtype,
          mentions: optionalStringArray(args.mentions),
          eventType: optionalString(args.eventType),
          content: contentObj,
          txnId: optionalString(args.txnId),
          replyToEventId: optionalString(args.replyToEventId),
          ackEventId: optionalString(args.ackEventId),
        })
      },
    },
    {
      name: 'im_room_manage',
      description:
        'Manage Matrix rooms and spaces: create a room or space (m.space), accept an invitation (join), invite another Matrix user_id, leave a room, or link a room under a space.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'join', 'invite', 'leave', 'link_space_child'],
            description: 'Room management operation to perform.',
          },
          name: { type: 'string', description: 'Room/space display name (for create).' },
          topic: { type: 'string', description: 'Room/space topic (for create).' },
          isSpace: { type: 'boolean', description: 'Create an m.space room when true (for create).' },
          visibility: {
            type: 'string',
            enum: ['private', 'public'],
            description: 'Room directory visibility (default: "private", for create).',
          },
          preset: {
            type: 'string',
            enum: ['private_chat', 'trusted_private_chat', 'public_chat'],
            description: 'Matrix room preset (default: "private_chat", for create).',
          },
          invite: {
            type: 'array',
            items: { type: 'string' },
            description: 'Initial Matrix user IDs to invite on room creation.',
          },
          roomAliasName: { type: 'string', description: 'Optional localpart for canonical room alias (for create).' },
          isDirect: { type: 'boolean', description: 'Mark room as direct message (for create).' },
          parentSpaceId: { type: 'string', description: 'Optional parent m.space ID to link the created room into.' },
          roomId: { type: 'string', description: 'Target room ID (!id:server) or alias.' },
          roomIdOrAlias: { type: 'string', description: 'Room ID or #alias to join (for join).' },
          userId: { type: 'string', description: 'Matrix user ID (@user:server) to invite (for invite).' },
          spaceId: { type: 'string', description: 'Parent space ID (for link_space_child).' },
          via: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional server names for m.space.child via list.',
          },
          reason: { type: 'string', description: 'Optional reason (for invite or leave).' },
        },
        additionalProperties: false,
      },
      execute: async (rawArgs) => {
        const args = asObject(rawArgs)
        const action = requireNonEmptyString(args.action, 'action') as
          | 'create'
          | 'join'
          | 'invite'
          | 'leave'
          | 'link_space_child'
        return runtime.manageRoom({
          action,
          name: optionalString(args.name),
          topic: optionalString(args.topic),
          isSpace: typeof args.isSpace === 'boolean' ? args.isSpace : undefined,
          visibility: args.visibility === 'public' ? 'public' : args.visibility === 'private' ? 'private' : undefined,
          preset:
            args.preset === 'private_chat' ||
            args.preset === 'trusted_private_chat' ||
            args.preset === 'public_chat'
              ? args.preset
              : undefined,
          invite: optionalStringArray(args.invite),
          roomAliasName: optionalString(args.roomAliasName),
          isDirect: typeof args.isDirect === 'boolean' ? args.isDirect : undefined,
          parentSpaceId: optionalString(args.parentSpaceId),
          roomId: optionalString(args.roomId),
          roomIdOrAlias: optionalString(args.roomIdOrAlias),
          userId: optionalString(args.userId),
          spaceId: optionalString(args.spaceId),
          via: optionalStringArray(args.via),
          reason: optionalString(args.reason),
        })
      },
    },
    {
      name: 'im_wait',
      description:
        'Long-poll Matrix /sync using this device next_batch cursor (auto-backfilling limited offline gaps and attaching mediaPath/mimetype when IM_MEDIA_DIR is configured). Defaults to onlyActionable=true so non-actionable noise consumes 0 LLM tokens.',
      inputSchema: {
        type: 'object',
        properties: {
          timeoutMs: {
            type: 'number',
            description: 'Long-poll wait budget in milliseconds (default: 25000; pass 0 for immediate catch-up poll).',
          },
          onlyActionable: {
            type: 'boolean',
            description:
              'When true (default), silently absorb non-actionable events and return only events passing the anti-echo wakeup gate (or invites).',
          },
          roomIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of room IDs or aliases to filter returned events.',
          },
          includeInvites: {
            type: 'boolean',
            description: 'Whether pending room invites wake the wait call (default: true).',
          },
          markHandledEventIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional event IDs to mark as handled for this user_id before syncing.',
          },
          autoMarkHandled: {
            type: 'boolean',
            description: 'When true, automatically mark returned actionable events as handled (default: false).',
          },
        },
        additionalProperties: false,
      },
      execute: async (rawArgs) => {
        const args = asObject(rawArgs)
        return runtime.waitEvents({
          timeoutMs: typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined,
          onlyActionable: typeof args.onlyActionable === 'boolean' ? args.onlyActionable : true,
          roomIds: optionalStringArray(args.roomIds),
          includeInvites: typeof args.includeInvites === 'boolean' ? args.includeInvites : true,
          markHandledEventIds: optionalStringArray(args.markHandledEventIds),
          autoMarkHandled: typeof args.autoMarkHandled === 'boolean' ? args.autoMarkHandled : false,
        })
      },
    },
  ]
}

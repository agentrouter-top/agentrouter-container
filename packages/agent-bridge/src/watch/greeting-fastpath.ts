// Fast-path detector & zero-read direct-reply directive for trivial conversational greeting turns.
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import { extractPreviewContextsFromEvent } from './prompt-safety.ts'
import { hasNonVoiceInputFiles, type PromptSyncResult } from './types.ts'

const MAX_GREETING_NORMALIZED_CHARS = 24
const MAX_GREETING_TOKENS = 3

const EXACT_GREETING_PHRASES = new Set([
  'good morning',
  'good afternoon',
  'good evening',
  'hi there',
  'hello there',
  'hey there',
  'anyone there',
  'are you there',
  '你好在吗',
  '您好在吗',
  '你好在么',
  '您好在么',
  '你好在不在',
  '您好在不在',
])

const PURE_GREETING_TOKENS = new Set([
  '你好',
  '您好',
  '你好呀',
  '你好啊',
  '你好哟',
  '您好呀',
  '您好啊',
  '哈喽',
  '哈罗',
  '嗨',
  '在吗',
  '在么',
  '在嘛',
  '在不在',
  '有人吗',
  '有人在吗',
  '早上好',
  '上午好',
  '中午好',
  '下午好',
  '晚上好',
  '早安',
  '午安',
  '晚安',
  '打个招呼',
  '测试',
  '测试一下',
  '试一下',
  'hi',
  'hello',
  'hey',
  'yo',
  'ping',
  'test',
])

const STRIP_DECORATION_RE =
  /[\u200b-\u200d\ufeff!！。.~～?？·…\p{Extended_Pictographic}\uFE0F]/gu
const SPLIT_SEGMENT_RE = /[\s,，、;；:：/]+/

export interface TrivialGreetingCheckInput {
  reason: string
  newCustomerEvents: readonly ProjectEvent[]
  syncResult: Pick<PromptSyncResult, 'downloaded' | 'skipped'>
  slashDirective?: unknown
  platformReplies?: readonly unknown[]
  meshItems?: readonly unknown[]
  voiceAttachments?: readonly unknown[]
}

/**
 * Returns true ONLY when the turn is a pure conversational greeting / ping with:
 * - zero customer-uploaded `inputs/` documents,
 * - zero attachments / voice notes / preview anchors / slash directives / platform or mesh relays,
 * - strictly short pure-greeting text (no task, question, file, or action intent).
 */
export function isTrivialGreetingTurn(input: TrivialGreetingCheckInput): boolean {
  if (input.reason === 'platform_reply' || input.reason === 'mesh_event') return false
  if (input.slashDirective) return false
  if ((input.platformReplies?.length ?? 0) > 0) return false
  if ((input.meshItems?.length ?? 0) > 0) return false
  if ((input.voiceAttachments?.length ?? 0) > 0) return false
  if (input.newCustomerEvents.length === 0) return false
  if (hasNonVoiceInputFiles(input.syncResult)) return false

  const bodies: string[] = []
  for (const evt of input.newCustomerEvents) {
    if (evt.actor.role !== 'customer') return false
    if (evt.payload.kind !== 'text') return false
    if (Array.isArray(evt.payload.attachments) && evt.payload.attachments.length > 0) return false
    if (extractPreviewContextsFromEvent(evt).length > 0) return false
    const raw = evt.payload.body.trim()
    if (!raw || raw.startsWith('/')) return false
    bodies.push(raw)
  }

  const combined = bodies.join(' ').trim()
  const cleaned = combined.replace(STRIP_DECORATION_RE, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!cleaned || cleaned.length > MAX_GREETING_NORMALIZED_CHARS) return false
  if (EXACT_GREETING_PHRASES.has(cleaned)) return true

  const tokens = cleaned.split(SPLIT_SEGMENT_RE).filter(Boolean)
  if (tokens.length === 0 || tokens.length > MAX_GREETING_TOKENS) return false
  return tokens.every((tok) => PURE_GREETING_TOKENS.has(tok))
}

/**
 * Append a crisp zero-read direct-reply directive for trivial greetings so Frontdesk replies
 * in ONE fast step (<10s) without wasting turns/credits reading pre-seeded starter boilerplate.
 */
export function appendFastGreetingDirectiveSection(
  lines: string[],
  opts: { hasStarterArtifacts: boolean },
): void {
  lines.push('', '## Fast Greeting Path (Zero-Read Direct Reply)')
  lines.push(
    '- The customer sent a brief conversational greeting with no uploaded documents or specific file request.',
  )
  lines.push(
    '- **Reply immediately in ONE fast step via `container_post_message`** (warm, concise Chinese in 2–4 short sentences: greet them, briefly introduce what you can help with, and ask what they would like to start or build next).',
  )
  lines.push(
    opts.hasStarterArtifacts
      ? '- **DO NOT call `container_space_read`, `container_space_list`, `Read`, `Glob`, or `container_dispatch_specialist`** to inspect pre-seeded starter boilerplate files (`working/*`, `deliverables/*`) before replying — the workspace overview is already in context; read files on demand only after the customer describes a concrete task.'
      : '- **DO NOT call `container_space_read`, `container_space_list`, `Read`, `Glob`, or `container_dispatch_specialist`** before replying — respond directly first and inspect files on demand once the customer shares a task.',
  )
}

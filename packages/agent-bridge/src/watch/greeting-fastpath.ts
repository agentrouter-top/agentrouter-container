// Pure fast-path detector, zero-jargon reply builder, eligibility gate, and fallback LLM directive for trivial greetings.
import type {
  BridgeAgentProfileResponse,
  ContainerDefinition,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { extractPreviewContextsFromEvent } from './prompt-safety.ts'
import type {
  analyzeCustomerBatchSlashIsolation,
  WatchDirectiveSlashCommand,
} from './slash-isolation.ts'
import {
  hasNonVoiceInputFiles,
  resolveCoordinatorLabel,
  resolveTeamSpecialists,
  type PromptSyncResult,
  type WatchLane,
} from './types.ts'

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

const SYSTEM_INTAKE_METADATA_KEYS = new Set([
  'entry',
  'recipeFamily',
  'recipeId',
  'starterFileId',
  'starterFilePath',
  'starterFilename',
  'starterTemplateId',
  'starterTemplateFileId',
  'starterTemplateVersion',
  'templateId',
  'source',
  'channel',
])

const STRIP_DECORATION_RE =
  /[\u200b-\u200d\ufeff!！。.~～?？·…\p{Extended_Pictographic}\uFE0F]/gu
const SPLIT_SEGMENT_RE = /[\s,，、;；:：/]+/
const FORBIDDEN_GREETING_COPY_RE = /免费|¥0|0元|\bfree\b/i
const CJK_CHAR_RE = /[\u3400-\u9fff]/
const LATIN_CHAR_RE = /[a-z]/i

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
 * Returns true when `intakeData` contains customer-supplied answers beyond system starter metadata.
 */
export function hasCustomerIntakeAnswers(
  intakeData: Record<string, unknown> | null | undefined,
): boolean {
  if (!intakeData || typeof intakeData !== 'object') return false
  for (const [key, value] of Object.entries(intakeData)) {
    if (SYSTEM_INTAKE_METADATA_KEYS.has(key)) continue
    if (value === null || value === undefined) continue
    if (typeof value === 'string') {
      if (value.trim().length > 0) return true
      continue
    }
    if (Array.isArray(value)) {
      if (value.length > 0) return true
      continue
    }
    if (typeof value === 'object') {
      if (Object.keys(value as Record<string, unknown>).length > 0) return true
      continue
    }
    return true
  }
  return false
}

function isEnglishOnlyGreeting(events: readonly ProjectEvent[]): boolean {
  let hasLatin = false
  for (const evt of events) {
    if (evt.payload.kind !== 'text') continue
    if (CJK_CHAR_RE.test(evt.payload.body)) return false
    if (LATIN_CHAR_RE.test(evt.payload.body)) hasLatin = true
  }
  return hasLatin
}

function extractShortWorkspaceName(container: ContainerDefinition | null | undefined): string {
  const raw = (container?.branding?.title || container?.name || '').trim()
  if (!raw) return ''
  const [head] = raw.split(/\s*·\s*|\s+[|—–-]\s+/)
  return (head || raw).trim().slice(0, 40)
}

function sanitizeCapabilitySummary(
  container: ContainerDefinition | null | undefined,
  agentProfile: BridgeAgentProfileResponse | null | undefined,
  useEnglish: boolean,
): string {
  const subtitle = (container?.branding?.subtitle || '').trim()
  if (subtitle && subtitle.length <= 100 && !FORBIDDEN_GREETING_COPY_RE.test(subtitle)) {
    return subtitle
  }
  const hasCustomSpecialists = Boolean(
    container?.agentProfile?.specialists?.length || agentProfile?.specialists?.length,
  )
  if (hasCustomSpecialists) {
    const labels = resolveTeamSpecialists(container, agentProfile)
      .map((s) => s.label?.trim())
      .filter((l): l is string => Boolean(l) && !FORBIDDEN_GREETING_COPY_RE.test(l))
      .slice(0, 4)
    if (labels.length > 0) return useEnglish ? labels.join(', ') : labels.join('、')
  }
  return ''
}

export interface InstantGreetingReplyInput {
  container?: ContainerDefinition | null
  agentProfile?: BridgeAgentProfileResponse | null
  newCustomerEvents: readonly ProjectEvent[]
}

/**
 * Build a crisp, warm, zero-jargon greeting dynamically from declarative ContainerDefinition & AgentProfile metadata.
 */
export function buildInstantGreetingReply(input: InstantGreetingReplyInput): string {
  const locale = (input.container?.branding?.locale ?? '').trim().toLowerCase()
  const englishGreeting = isEnglishOnlyGreeting(input.newCustomerEvents)
  const useEnglish = englishGreeting && (locale === '' || locale.startsWith('en'))

  const workspaceName = extractShortWorkspaceName(input.container)
  const rawCoord = resolveCoordinatorLabel(input.container, input.agentProfile).trim()
  const customCoord = rawCoord && rawCoord !== 'Coordinator' ? rawCoord : ''
  const capabilities = sanitizeCapabilitySummary(input.container, input.agentProfile, useEnglish)

  if (useEnglish) {
    const intro = workspaceName
      ? `Hello! Welcome to ${workspaceName}${customCoord ? ` — I'm ${customCoord}` : ''}.`
      : `Hello!${customCoord ? ` I'm ${customCoord},` : ''} ready to help.`
    const scope = capabilities ? `We can help with ${capabilities}. ` : ''
    return `${intro}\n\n${scope}Tell me what you'd like to work on, or upload any relevant files, and we'll get started right away.`
  }

  const intro = workspaceName
    ? `你好！欢迎来到${workspaceName}${customCoord ? `，我是${customCoord}` : ''}。`
    : `你好！${customCoord ? `我是${customCoord}，` : ''}很高兴为你服务。`
  const scope = capabilities ? `这里支持${capabilities}。` : ''
  return `${intro}\n\n${scope}直接告诉我这次想做什么、核心目标或需要处理的问题，也可以随时上传相关资料，我们马上开始。`
}

export interface InstantGreetingEligibilityInput {
  disableEnv?: string
  lane: WatchLane
  currentConversationId: string | null
  turnCount: number
  compactSeedPromptText: string | null
  slashBatch: ReturnType<typeof analyzeCustomerBatchSlashIsolation>
  effectiveSlashDirective: { command: WatchDirectiveSlashCommand; focusText?: string } | null
  claimedProject: Project
  activeWorkerCount: number
  hasPostEvent: boolean
  reason: string
  newCustomerEvents: readonly ProjectEvent[]
  preTurnReplies: readonly unknown[]
  preTurnMeshItems: readonly unknown[]
}

/** Pure synchronous pre-flight gate for the zero-LLM instant first-turn greeting path. */
export function canTryInstantFirstTurnGreeting(input: InstantGreetingEligibilityInput): boolean {
  if (input.disableEnv === '1') return false
  if (input.lane !== 'frontdesk' && input.lane !== 'single') return false
  if (input.currentConversationId || input.turnCount > 0) return false
  if (input.compactSeedPromptText) return false
  if (
    input.slashBatch.allEventsBlocked ||
    input.slashBatch.controlCommand ||
    input.slashBatch.directiveCommand
  ) {
    return false
  }
  if (input.claimedProject.deliveryReleaseMode === 'manual_release') return false
  if (input.claimedProject.workflowMode === 'consult' && !input.claimedProject.uploadUnlocked) {
    return false
  }
  if (input.claimedProject.studioStatus?.state === 'running') return false
  if (input.activeWorkerCount > 0) return false
  if ((input.claimedProject.handoffSummarySeq ?? 0) > 0) return false
  if (input.claimedProject.handoffSummary?.trim()) return false
  if (hasCustomerIntakeAnswers(input.claimedProject.intakeData)) return false
  if (!input.hasPostEvent) return false

  return isTrivialGreetingTurn({
    reason: input.reason,
    newCustomerEvents: input.newCustomerEvents,
    syncResult: { downloaded: [], skipped: [] },
    slashDirective: input.effectiveSlashDirective,
    platformReplies: input.preTurnReplies,
    meshItems: input.preTurnMeshItems,
  })
}

/**
 * Append a crisp zero-read direct-reply directive for trivial greetings when the LLM runner is invoked
 * (e.g., Turn 2+ greetings, projects with customer intake data, or when instant greeting is disabled).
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

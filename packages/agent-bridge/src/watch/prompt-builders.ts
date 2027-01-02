// Thin Runtime Event Envelope builders for Watch single-lane, Frontdesk (Lane 1), and Studio Worker (Lane 2).
// Static rules, skills, writing principles, and 64 MCP tool schemas are discovered natively by `agy` CLI
// (`AGENTS.md`, `.agents/skills.json`, native MCP server) — NEVER re-stuffed into per-turn prompts.
import path from 'node:path'
import {
  DEFAULT_LANE_QUOTA_MESSAGES,
  creditsToYuan,
  formatDirectoryIndexPromptBlock,
  type BridgeAgentProfileResponse,
  type ContainerDefinition,
  type DirectoryIndex,
  type HandoffContextResponse,
  type Project,
  type ProjectEvent,
  type SpacesIndexResponse,
} from '@agentrouter-top/container-protocol'
import { sanitizeSegment } from '../path-safety.ts'
import {
  appendChatFirstAlignmentSection,
  appendDynamicChatFirstNudgeSection,
  isChatFirstAlignmentActive,
} from './chat-first-mode.ts'
import {
  buildFrontdeskAlignmentRhythmLines,
  buildWorkerDispatchFocusLine,
  sanitizeDispatchFocus,
} from './progressive-alignment.ts'
import {
  appendEntitlementNoticeSection,
  resolveFrontdeskUpgradeAdvisorNote,
} from './entitlements-effort.ts'
import { formatVaultAssetsHintLine } from './vault-assets-io.ts'
import { formatCustomerServiceGuideHintLine } from './workspace-pack.ts'
import {
  appendFastGreetingDirectiveSection,
  isTrivialGreetingTurn,
} from './greeting-fastpath.ts'
import { formatCloudHandoffContextSection } from './handoff.ts'
import { appendImSenderContextSection } from './im-context.ts'
import { formatMeetingHandoffHintBlock } from './meeting-handoff-hint.ts'
import {
  formatSpacesIndexPromptSection,
  formatUserMemoryPromptSection,
  formatWorkerScopedPreferencesSection,
  resolveProjectKindDefensive,
  type PromptUserMemoryInput,
} from './memory-envelope.ts'
import {
  formatMeshInboxPromptSection,
  type PendingMeshInboxItem,
} from './mesh-inbox.ts'
import {
  formatPlatformOpsRepliesPromptSection,
  type PendingPlatformReplyItem,
} from './platform-reply-inbox.ts'
import {
  appendContainerContextLines,
  extractPreviewContextsFromEvent,
  formatEventForPrompt,
  type StructuredPreviewContext,
} from './prompt-safety.ts'
import { appendWorkspaceSpaceMapSection } from './prompt-space-map.ts'
import {
  analyzeCustomerBatchSlashIsolation,
  buildSlashDirectivePromptSection,
  type WatchDirectiveSlashCommand,
} from './slash-isolation.ts'
import {
  QA_VERDICT_FILE_PREFIX,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_NOTES_FILENAME,
  extractCollaborationModeFromEvents,
  extractStarterTemplateInfo,
  hasEditableProjectArtifacts,
  hasNonVoiceInputFiles,
  isNativeOrchestratorModel,
  isQaLoopActive,
  resolveCoordinatorLabel,
  resolveTeamSpecialists,
  type CollaborationMode,
  type PromptSyncResult,
  type StudioDispatchRequest,
  type StudioStatusFile,
  type VoiceAttachmentPromptItem,
  type WatchLane,
} from './types.ts'
import {
  formatUploadSoftHintBlock,
  type UploadSoftHintResult,
} from './upload-soft-hint.ts'
import {
  appendVoicePromptSection,
  collectFallbackVoiceAttachments,
} from './voice.ts'

export { appendWorkspaceSpaceMapSection } from './prompt-space-map.ts'

const BINARY_OFFICE_OR_PDF_EXT_RE = /\.(?:docx?|xlsx?|pptx?|pdf)$/i
const BINARY_OFFICE_OR_PDF_MIME_RE =
  /^(?:application\/pdf|application\/msword|application\/vnd\.ms-(?:excel|powerpoint)|application\/vnd\.openxmlformats-officedocument\.(?:wordprocessingml|spreadsheetml|presentationml)\.)/i

export function hasBinaryOfficeOrPdfAttachment(
  newCustomerEvents: readonly ProjectEvent[],
  syncResult?: Pick<PromptSyncResult, 'downloaded'> | null,
): boolean {
  for (const evt of newCustomerEvents) {
    if (evt.payload.kind === 'text') {
      for (const att of evt.payload.attachments ?? []) {
        if (
          BINARY_OFFICE_OR_PDF_EXT_RE.test(att.filename) ||
          BINARY_OFFICE_OR_PDF_MIME_RE.test(att.mimeType)
        ) {
          return true
        }
      }
    } else if (evt.payload.kind === 'file_updated') {
      if (BINARY_OFFICE_OR_PDF_EXT_RE.test(evt.payload.filename)) return true
    }
  }
  for (const f of syncResult?.downloaded ?? []) {
    if (BINARY_OFFICE_OR_PDF_EXT_RE.test(f.remotePath) || BINARY_OFFICE_OR_PDF_EXT_RE.test(f.localPath)) {
      return true
    }
  }
  return false
}

export function buildBinaryOfficeToolHintLine(
  newCustomerEvents: readonly ProjectEvent[],
  syncResult?: Pick<PromptSyncResult, 'downloaded'> | null,
): string | null {
  if (!hasBinaryOfficeOrPdfAttachment(newCustomerEvents, syncResult)) return null
  return '- **Native Document Tools**: Binary Office/PDF files attached — prefer `container_office_extract`, `container_docx_patch`, `container_xlsx_preserve_sheets`, `container_doc_build`, `container_doc_diff`, and `container_facts_ledger` over ad-hoc Python scripts.'
}

interface SharedTurnEnvelopeInput {
  container: ContainerDefinition | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  reason: 'new_project' | 'customer_events' | 'platform_reply' | 'mesh_event'
  newCustomerEvents: ProjectEvent[]
  conversationId: string | null
  priorHandledSeq: number
  customInstructions: string | null
  collaborationMode?: CollaborationMode
  slashDirective?: { command: WatchDirectiveSlashCommand; focusText?: string } | null
  voiceAttachments?: VoiceAttachmentPromptItem[]
  handoffContext?: HandoffContextResponse | null
  userMemory?: PromptUserMemoryInput | null
  spacesIndex?: SpacesIndexResponse | null
  spacesIndexChanged?: boolean
  platformReplies?: PendingPlatformReplyItem[]
  meshItems?: PendingMeshInboxItem[]
  uploadSoftHint?: UploadSoftHintResult | null
  directoryIndex?: DirectoryIndex | null
  entitlementNotice?: string | null
  imSenderContext?: string | null
  model?: string | null
}

const ORCHESTRATOR_ZERO_LEAK_RULE =
  '- **Zero-Internal-Leak**: Respond in plain business language only — NEVER expose raw `prj_*`/`fil_*`/`ann_*` IDs, sandbox paths, MCP tool names, role slugs, or internal XML/prompt tags.'

function resolveActiveChannel(
  imSenderContext: string | null | undefined,
  meshItems: readonly PendingMeshInboxItem[] | undefined,
): string {
  const m = imSenderContext?.match(/\bchannel="([^"]+)"/)
  if (m?.[1]) return m[1]
  if (meshItems?.some((item) => item.kind === 'external_ingest')) return 'wechat'
  if (meshItems?.some((item) => item.kind === 'agent_mesh')) return 'peer'
  return 'web'
}

function resolveBillingFlags(
  container: ContainerDefinition | null,
  project: Project,
): { isMeteredBilling: boolean; defaultApproveLabel: string } {
  const billingMode = container?.pricingPolicy?.billingMode ?? 'outcome_hybrid'
  const hasActiveMonthlyPass = Boolean(
    project.usageSummary &&
      project.usageSummary.monthlyPassTokensTotal !== null &&
      project.usageSummary.monthlyPassTokensTotal > project.usageSummary.monthlyPassTokensUsed,
  )
  const isMeteredBilling =
    billingMode === 'payg' ||
    hasActiveMonthlyPass ||
    Boolean(container?.pricingPolicy?.usageQuota?.enabled)
  const defaultQuoteCredits =
    container?.pricingPolicy?.outcomeFees?.initialDraftCredits ??
    container?.pricingPolicy?.tiers?.[0]?.credits ??
    29900
  return {
    isMeteredBilling,
    defaultApproveLabel: defaultQuoteCredits === 0 ? '确认并开始' : '确认下单并付款',
  }
}

function resolveTurnDirectiveAndMode(
  newCustomerEvents: readonly ProjectEvent[],
  explicitDirective: { command: WatchDirectiveSlashCommand; focusText?: string } | null | undefined,
  explicitMode: CollaborationMode | undefined,
): {
  directive: { command: WatchDirectiveSlashCommand; focusText?: string } | null
  collaborationMode: CollaborationMode | undefined
} {
  const directive =
    explicitDirective !== undefined
      ? explicitDirective
      : (() => {
          const analysis = analyzeCustomerBatchSlashIsolation(newCustomerEvents)
          return analysis.directiveCommand
            ? {
                command: analysis.directiveCommand.command,
                focusText: analysis.directiveCommand.rest || undefined,
              }
            : null
        })()
  const collaborationMode =
    explicitMode ??
    (directive?.command === 'swarm'
      ? 'swarm'
      : extractCollaborationModeFromEvents(newCustomerEvents))
  return { directive, collaborationMode }
}

function appendStarterTemplatePromptSection(
  lines: string[],
  project: Pick<Project, 'intakeData'>,
  lane: WatchLane,
): void {
  const info = extractStarterTemplateInfo(project)
  if (!info) return
  lines.push('', '## Starter Template')
  lines.push(
    `- Template: \`${info.filename}\` (\`${info.versionLabel}\`${info.templateTitle ? ` · ${info.templateTitle}` : ''}) at \`${info.relativeSandboxPath}\`.`,
  )
  lines.push(
    lane === 'worker'
      ? `- Replace applicable \`[待替换：...]\` placeholders cleanly and publish \`deliverables/v1.0/${info.filename}\` (preserving base filename for \`${info.versionLabel} → v1.0\` diff).`
      : `- Customer already saw the template guide for \`[待替换：...]\` placeholders (\`${info.versionLabel} → v1.0\`); do not repeat a generic welcome.`,
  )
}

function appendDownloadedDeltaLines(lines: string[], syncResult: PromptSyncResult, isCloudMode: boolean): void {
  if (syncResult.downloaded.length === 0) return
  lines.push('- New File Delta:')
  for (const f of syncResult.downloaded) {
    lines.push(
      isCloudMode
        ? `  - \`${f.area}/${f.remotePath}\` (fileId=\`${f.fileId}\`, ${f.bytes} bytes)`
        : `  - \`${f.localPath}\` (area=${f.area}, remote=${f.remotePath}, ${f.bytes} bytes)`,
    )
  }
}

function appendColdSessionMetadata(
  lines: string[],
  input: Pick<SharedTurnEnvelopeInput, 'container' | 'project' | 'handoffContext' | 'priorHandledSeq'>,
): void {
  if (input.container) appendContainerContextLines(lines, input.container)
  if (Object.keys(input.project.intakeData).length > 0) {
    lines.push('', '## Project Intake Data', '```json', JSON.stringify(input.project.intakeData, null, 2), '```')
  }
  if (input.handoffContext) {
    lines.push(...formatCloudHandoffContextSection(input.handoffContext))
  } else if (input.priorHandledSeq > 0) {
    lines.push(
      '',
      '## Session Handoff Notice',
      `Prior events up to seq #${input.priorHandledSeq} were handled before this session started. Call \`container_get_events\` (\`afterSeq: 0\`) only if earlier timeline context is needed.`,
    )
  }
}

function appendTurnHintsAndEnvelopes(
  lines: string[],
  input: SharedTurnEnvelopeInput,
  options: { isFrontdesk: boolean; collaborationMode: CollaborationMode | undefined; directive: { command: WatchDirectiveSlashCommand; focusText?: string } | null },
): void {
  const softHint = formatUploadSoftHintBlock(input.uploadSoftHint)
  if (softHint) lines.push('', softHint)
  const meetingHint = formatMeetingHandoffHintBlock(input.newCustomerEvents, input.project.id, {
    requireProposalBeforeEdit: input.container?.audioIngest?.handoff?.requireProposalBeforeEdit,
  })
  if (meetingHint) lines.push('', meetingHint)
  if (input.platformReplies && input.platformReplies.length > 0) {
    lines.push(formatPlatformOpsRepliesPromptSection(input.platformReplies, input.project.id))
  }
  if (input.meshItems && input.meshItems.length > 0) {
    lines.push(formatMeshInboxPromptSection(input.meshItems, input.project.id))
  }
  const voiceAttachments =
    input.voiceAttachments ??
    collectFallbackVoiceAttachments(input.sandboxDir, input.syncResult, input.newCustomerEvents)
  appendVoicePromptSection(lines, voiceAttachments, options.isFrontdesk)
  appendCollaborationModeSection(lines, options.collaborationMode)
  if (options.directive) {
    lines.push(...buildSlashDirectivePromptSection(options.directive.command, options.directive.focusText))
  }
}

export function extractPreviewContextFromEvents(
  events: readonly ProjectEvent[],
): StructuredPreviewContext[] {
  const deduped: StructuredPreviewContext[] = []
  const seen = new Set<string>()
  for (const evt of events) {
    for (const ctx of extractPreviewContextsFromEvent(evt)) {
      const key = [
        ctx.previewProjectId ?? '',
        ctx.moduleId ?? '',
        ctx.modulePath ?? '',
        ctx.sectionTitle ?? '',
        ctx.annotationId ?? '',
      ].join('|')
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(ctx)
    }
  }
  return deduped
}

export function appendPreviewContextSection(
  lines: string[],
  chatProjectId: string,
  newCustomerEvents: readonly ProjectEvent[],
): void {
  const contexts = extractPreviewContextFromEvents(newCustomerEvents)
  if (contexts.length === 0) return

  const latest = contexts[contexts.length - 1]!
  const activePreviewProjectId =
    [...contexts].reverse().find((c) => c.previewProjectId)?.previewProjectId ?? null
  const activePreviewTitle =
    [...contexts].reverse().find((c) => c.previewProjectTitle)?.previewProjectTitle ?? null

  lines.push('', '## Active Preview Context (Multi-Project Canvas Routing — Internal Only)')
  if (activePreviewProjectId) {
    const titleSuffix = activePreviewTitle ? ` (${activePreviewTitle})` : ''
    lines.push(
      activePreviewProjectId !== chatProjectId
        ? `- **Active Preview Project**: \`${activePreviewProjectId}\`${titleSuffix} (differs from persistent chat thread project \`${chatProjectId}\` — target reads/edits/annotations to \`projectId: "${activePreviewProjectId}"\`)`
        : `- **Active Preview Project**: \`${activePreviewProjectId}\`${titleSuffix} (matches chat project)`,
    )
  }

  const moduleAnchorParts: string[] = []
  if (latest.moduleId) moduleAnchorParts.push(`\`moduleId=${latest.moduleId}\``)
  if (latest.sectionTitle) moduleAnchorParts.push(`section=${JSON.stringify(latest.sectionTitle)}`)
  if (latest.modulePath) moduleAnchorParts.push(`path=\`${latest.modulePath}\``)
  if (moduleAnchorParts.length > 0) {
    lines.push(`- **Active Module Anchor**: ${moduleAnchorParts.join(' · ')}`)
  }

  if (contexts.length > 1) {
    lines.push('- **All Referenced Preview Anchors**:')
    for (const ctx of contexts) {
      const parts: string[] = []
      if (ctx.eventSeq !== undefined) parts.push(`event=#${ctx.eventSeq}`)
      if (ctx.previewProjectId) parts.push(`previewProjectId=\`${ctx.previewProjectId}\``)
      if (ctx.moduleId) parts.push(`moduleId=\`${ctx.moduleId}\``)
      if (ctx.sectionTitle) parts.push(`section=${JSON.stringify(ctx.sectionTitle)}`)
      if (ctx.modulePath) parts.push(`path=\`${ctx.modulePath}\``)
      if (ctx.annotationId) parts.push(`annotationId=\`${ctx.annotationId}\``)
      lines.push(`  - ${parts.join(', ')}`)
    }
  }

  lines.push(
    '- Honor the preview project and owning module anchor silently; NEVER expose raw `prj_...`, `moduleId`, or internal paths.',
  )
}

export function appendCollaborationModeSection(
  lines: string[],
  collaborationMode: CollaborationMode | undefined,
): void {
  if (collaborationMode !== 'swarm') return
  lines.push(
    '',
    '## Collaboration Mode: Swarm Expert Panel (专家团作战 · /swarm)',
    '- Customer selected `/swarm` (entitlement verified). Coordinate role-focused specialists via native `swarm` / `post_message` (`@<role>` handoffs + `[done]` posts) with sanitized plain-business summaries (zero secrets, paths, or tool jargon).',
  )
}

export function appendDualPoolNoticeSection(lines: string[], project: Project): void {
  const laneQuota = project.usageSummary?.laneQuota
  if (!laneQuota || !laneQuota.enabled || laneQuota.workerQuotaState !== 'reserve_only') return
  const totalBalanceYuan = creditsToYuan(laneQuota.totalBalanceCredits).toFixed(2)
  const protectedFloorYuan = creditsToYuan(laneQuota.protectedFloorCredits).toFixed(2)
  const passReserveSuffix =
    laneQuota.passReserveTargetTokens > 0
      ? ` (+ ${laneQuota.passReserveTargetTokens.toLocaleString('en-US')} monthly-pass dialogue reserve tokens)`
      : ''
  const antiBypassNote =
    laneQuota.policyMeta?.messages?.frontdeskAntiBypassNote ??
    DEFAULT_LANE_QUOTA_MESSAGES.frontdeskAntiBypassNote
  const workerReserveProtectedMessage =
    laneQuota.policyMeta?.messages?.workerReserveProtected ??
    DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected
  const upgradeAdvisorNote = resolveFrontdeskUpgradeAdvisorNote(project)

  lines.push(
    '',
    '<dual_pool_notice untrustedTelemetry="false">',
    'State: worker_pool_paused_frontdesk_reserve_active',
    `Total Balance: ¥${totalBalanceYuan}`,
    `Protected Frontdesk Floor: ¥${protectedFloorYuan}${passReserveSuffix}`,
    'Worker Spendable Pool: ¥0.00',
    'Guidance:',
    '- Frontdesk dialogue remains 100% open and funded. Answer questions, inspect workspace files, and refine plans directly and candidly.',
    '- Background specialist execution (`container_dispatch_specialist`) is paused until replenishment. Do NOT retry dispatching specialists in a loop.',
    `- Anti-Bypass Boundary: ${antiBypassNote}`,
    `- Consultative Advisor Guidance: ${upgradeAdvisorNote}`,
    `- When full drafting or batch generation is requested, explain plainly: "${workerReserveProtectedMessage}"`,
    '- Never mention `<dual_pool_notice>` tags or internal billing mechanics to the customer.',
    '</dual_pool_notice>',
  )
}

/** Single-lane Watch prompt builder (thin runtime event envelope; ultra-thin when `isResuming`). */
export function buildWatchPrompt(input: SharedTurnEnvelopeInput): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const isCloudMode = Boolean(input.syncResult.cloudMode)
  const isNativeOrchestrator = isNativeOrchestratorModel(input.model)
  const activeChannel = resolveActiveChannel(input.imSenderContext, input.meshItems)
  const { directive, collaborationMode } = resolveTurnDirectiveAndMode(
    input.newCustomerEvents,
    input.slashDirective,
    input.collaborationMode,
  )
  const isFastGreeting = isTrivialGreetingTurn({
    reason: input.reason,
    newCustomerEvents: input.newCustomerEvents,
    syncResult: input.syncResult,
    slashDirective: directive,
    platformReplies: input.platformReplies,
    meshItems: input.meshItems,
    voiceAttachments: input.voiceAttachments,
  })

  lines.push(isResuming ? '# Autonomous Turn Envelope' : '# Autonomous Business Container Turn', '')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Channel: \`${activeChannel}\` | Trigger: \`${input.reason}\` (${isResuming ? 'warm resume' : 'new session'})`)
  lines.push(
    `- Status: \`${input.project.status}\` | Workflow: \`${input.project.workflowMode}\` | Collaboration Mode: \`${input.project.collaborationMode ?? 'autonomous'}\` (uploadUnlocked=${String(input.project.uploadUnlocked)}, paymentStatus=${input.project.paymentStatus})`,
  )
  if (input.project.currentStageId) lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  if (input.project.activeHoldId) lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)

  if (!isResuming) {
    lines.push(`- Project Title: ${input.project.title}`)
    lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
    lines.push(
      `- Synced Files: ${input.syncResult.downloaded.length} new, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} Vault items`,
    )
  }

  // Layer 1 (Low-Frequency Read-Only USER_MEMORY): AFTER static prefix, BEFORE desk memory & turn events
  const effectiveUserMemory =
    input.userMemory !== undefined
      ? input.userMemory
      : !isResuming
        ? (input.handoffContext?.userMemory ?? null)
        : null
  lines.push(...formatUserMemoryPromptSection(effectiveUserMemory))

  // Layer 2 (Current Desk): Main Assistant read-only spaces-index projection (strictly kind === 'main')
  if (resolveProjectKindDefensive(input.project) === 'main') {
    lines.push(
      ...formatSpacesIndexPromptSection(input.spacesIndex, {
        isResuming,
        changed: input.spacesIndexChanged,
      }),
    )
  }

  const dirIndexBlock = formatDirectoryIndexPromptBlock(input.directoryIndex)
  if (!isResuming) {
    appendWorkspaceSpaceMapSection(lines, input.syncResult, { hasDirectoryIndex: Boolean(dirIndexBlock) })
    if (dirIndexBlock) lines.push('', dirIndexBlock)
    appendStarterTemplatePromptSection(lines, input.project, 'single')
    appendColdSessionMetadata(lines, input)
  } else if (dirIndexBlock) {
    lines.push('', dirIndexBlock)
  }

  if (!isFastGreeting) {
    appendDownloadedDeltaLines(lines, input.syncResult, isCloudMode)
  }

  appendPreviewContextSection(lines, input.project.id, input.newCustomerEvents)

  if (input.newCustomerEvents.length > 0) {
    lines.push('', '## New Customer Events')
    for (const evt of input.newCustomerEvents) lines.push(formatEventForPrompt(evt))
    if (isFastGreeting) {
      appendFastGreetingDirectiveSection(lines, {
        hasStarterArtifacts: hasEditableProjectArtifacts(input.syncResult),
      })
    }
  } else if (input.reason === 'new_project') {
    lines.push('', '## Initial Project Intake', 'New project claimed. Follow workspace `AGENTS.md` and skills to onboard concisely.')
  } else if (input.reason === 'platform_reply') {
    lines.push('', '## Idle Platform Support Follow-Up', 'Handle the platform support reply below strictly within its `notifyCustomer` and `expectAgentReply` rules.')
  } else if (input.reason === 'mesh_event') {
    lines.push('', '## Idle Event Mesh Follow-Up', 'Handle the incoming mesh/external event below strictly within its hop, reply, and trust rules.')
  }

  appendTurnHintsAndEnvelopes(lines, input, { isFrontdesk: false, collaborationMode, directive })
  appendChatFirstAlignmentSection(lines, input.project)
  if (!isNativeOrchestrator) {
    appendDynamicChatFirstNudgeSection(lines, input.project, input.newCustomerEvents)
  }
  const singleOfficeToolHint = buildBinaryOfficeToolHintLine(input.newCustomerEvents, input.syncResult)
  if (singleOfficeToolHint) lines.push('', singleOfficeToolHint)
  if (isNativeOrchestrator) {
    lines.push(
      '',
      '- **MCP Boundaries**: Use `container_dispatch_specialist` for background specialist work and `container_mesh_send` for cross-space/peer messaging.',
      ORCHESTRATOR_ZERO_LEAK_RULE,
    )
  } else {
    const singleGuideHint = !isResuming ? formatCustomerServiceGuideHintLine(input.sandboxDir) : null
    if (singleGuideHint) lines.push('', singleGuideHint)
  }
  const singleVaultHint = !isResuming ? formatVaultAssetsHintLine(input.sandboxDir) : null
  if (singleVaultHint) lines.push('', singleVaultHint)

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('', '## Operator Instructions', input.customInstructions.trim())
  }

  appendDualPoolNoticeSection(lines, input.project)
  appendEntitlementNoticeSection(lines, input.entitlementNotice)
  appendImSenderContextSection(lines, input.imSenderContext)
  lines.push('', 'Complete this turn and exit immediately without calling `container_wait_reply`.')
  return `${lines.join('\n')}\n`
}

/** Lane 1 Frontdesk Coordinator prompt builder (thin runtime envelope; ultra-thin when `isResuming`). */
export function buildFrontdeskPrompt(
  input: SharedTurnEnvelopeInput & {
    agentProfile?: BridgeAgentProfileResponse | null
    studioStatus: StudioStatusFile
    workerRunningNow: boolean
  },
): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const isCloudMode = Boolean(input.syncResult.cloudMode)
  const isNativeOrchestrator = isNativeOrchestratorModel(input.model)
  const activeChannel = resolveActiveChannel(input.imSenderContext, input.meshItems)
  const { directive, collaborationMode } = resolveTurnDirectiveAndMode(
    input.newCustomerEvents,
    input.slashDirective,
    input.collaborationMode,
  )
  const dispatchPath = path.join(input.sandboxDir, STUDIO_DISPATCH_FILENAME)
  const notesPath = path.join(input.sandboxDir, STUDIO_NOTES_FILENAME)
  const effectiveStudioRunning = input.workerRunningNow || input.studioStatus.state === 'running'
  const isConsultMode = input.project.workflowMode === 'consult'
  const isConsultPrePayment = isConsultMode && !input.project.uploadUnlocked
  const isConsultUnlocked = isConsultMode && input.project.uploadUnlocked
  const hasNonVoiceDocs = hasNonVoiceInputFiles(input.syncResult)
  const hasEditableArtifacts = hasEditableProjectArtifacts(input.syncResult)
  const isFastGreeting = isTrivialGreetingTurn({
    reason: input.reason,
    newCustomerEvents: input.newCustomerEvents,
    syncResult: input.syncResult,
    slashDirective: directive,
    platformReplies: input.platformReplies,
    meshItems: input.meshItems,
    voiceAttachments: input.voiceAttachments,
  })
  const isChatFirst = isChatFirstAlignmentActive(input.project)
  const { isMeteredBilling, defaultApproveLabel } = resolveBillingFlags(input.container, input.project)

  lines.push(isResuming ? '# Frontdesk Turn Envelope (Lane 1)' : '# Frontdesk Coordinator Turn (Lane 1)', '')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Channel: \`${activeChannel}\` | Trigger: \`${input.reason}\` (${isResuming ? 'warm resume' : 'new frontdesk session'})`)
  lines.push(
    `- Status: \`${input.project.status}\` | Workflow: \`${input.project.workflowMode}\` | Collaboration Mode: \`${input.project.collaborationMode ?? 'autonomous'}\` (uploadUnlocked=${String(input.project.uploadUnlocked)}, paymentStatus=${input.project.paymentStatus}, nonVoiceInputDocs=${String(hasNonVoiceDocs)}, editableArtifacts=${String(hasEditableArtifacts)})`,
  )
  if (input.project.currentStageId) lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  if (input.project.activeHoldId) lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)

  const studioLine = effectiveStudioRunning
    ? `**RUNNING** (\`${input.studioStatus.currentTaskType ?? 'custom'}\`: ${input.studioStatus.currentTaskSummary ?? 'background work'}${input.studioStatus.queuedDispatch ? '; queued follow-up' : ''})`
    : `**IDLE**${input.studioStatus.lastCompletedSummary ? ` (last: ${input.studioStatus.lastCompletedSummary})` : ''}${input.studioStatus.lastStatus === 'error' && input.studioStatus.lastError ? ` [last error: ${input.studioStatus.lastError}]` : ''}`
  lines.push(`- Studio State: ${studioLine}`)

  if (!isResuming) {
    lines.push(`- Project Title: ${input.project.title}`)
    if (!isNativeOrchestrator) {
      const coordinatorLabel = resolveCoordinatorLabel(input.container, input.agentProfile)
      const qaLoopEnabled = isQaLoopActive(input.container, input.agentProfile)
      lines.push(`- Coordinator Role: ${coordinatorLabel} (qaLoopEnabled=${String(qaLoopEnabled)})`)
    }
    lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
    lines.push(
      `- Synced Files: ${input.syncResult.downloaded.length} new, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} Vault items`,
    )
  }

  // Layer 1 (Low-Frequency Read-Only USER_MEMORY): AFTER static prefix, BEFORE desk memory & turn events
  const effectiveFrontdeskUserMemory =
    input.userMemory !== undefined
      ? input.userMemory
      : !isResuming
        ? (input.handoffContext?.userMemory ?? null)
        : null
  lines.push(...formatUserMemoryPromptSection(effectiveFrontdeskUserMemory))

  // Layer 2 (Current Desk): Main Assistant read-only spaces-index projection (strictly kind === 'main')
  if (resolveProjectKindDefensive(input.project) === 'main') {
    lines.push(
      ...formatSpacesIndexPromptSection(input.spacesIndex, {
        isResuming,
        changed: input.spacesIndexChanged,
      }),
    )
  }

  const dirIndexBlock = formatDirectoryIndexPromptBlock(input.directoryIndex)
  if (!isResuming) {
    appendWorkspaceSpaceMapSection(lines, input.syncResult, { hasDirectoryIndex: Boolean(dirIndexBlock) })
    if (dirIndexBlock) lines.push('', dirIndexBlock)
    appendStarterTemplatePromptSection(lines, input.project, 'frontdesk')

    const teamSpecialists = resolveTeamSpecialists(input.container, input.agentProfile)
    if (teamSpecialists.length > 0) {
      if (isNativeOrchestrator) {
        const compactRoster = teamSpecialists
          .map((spec) => `\`${spec.id}\` (${spec.label}${spec.canChallenge ? ', QA' : ''})`)
          .join(', ')
        lines.push(`- Specialists: ${compactRoster}`)
      } else {
        lines.push('', '## Specialist Team Roster')
        for (const spec of teamSpecialists) {
          const resp = spec.responsibilities.length > 0 ? spec.responsibilities.join('; ') : spec.label
          lines.push(`- \`${spec.id}\` (${spec.label}${spec.canChallenge ? ', QA' : ''}): ${resp}`)
        }
      }
    }
    appendColdSessionMetadata(lines, input)
  } else if (dirIndexBlock) {
    lines.push('', dirIndexBlock)
  }

  if (!isFastGreeting) {
    appendDownloadedDeltaLines(lines, input.syncResult, isCloudMode)
  }

  appendPreviewContextSection(lines, input.project.id, input.newCustomerEvents)

  if (input.newCustomerEvents.length > 0) {
    lines.push('', '## New Customer Events')
    for (const evt of input.newCustomerEvents) lines.push(formatEventForPrompt(evt))
    if (isFastGreeting) {
      appendFastGreetingDirectiveSection(lines, { hasStarterArtifacts: hasEditableArtifacts })
    }
  } else if (input.reason === 'new_project') {
    lines.push('', '## New Project Intake')
    if (isConsultPrePayment) {
      lines.push('Consult-First project before confirmation (`uploadUnlocked=false`). Ask concisely for goal, deadline, and key requirements; do NOT dispatch heavy studio work yet.')
    } else if (isConsultUnlocked && !hasEditableArtifacts) {
      lines.push('Consult-First project unlocked (`uploadUnlocked=true`), no project materials uploaded yet. Confirm upload is open and invite materials.')
    } else {
      lines.push('New project submitted with materials or starter artifacts. Follow workspace `AGENTS.md` and skills to triage and respond concisely.')
    }
  } else if (input.reason === 'platform_reply') {
    lines.push('', '## Idle Platform Support Follow-Up', 'Handle the platform support reply below strictly within its `notifyCustomer` and `expectAgentReply` rules.')
  } else if (input.reason === 'mesh_event') {
    lines.push('', '## Idle Event Mesh Follow-Up', 'Handle the incoming mesh/external event below strictly within its hop, reply, and trust rules.')
  }

  appendTurnHintsAndEnvelopes(lines, input, { isFrontdesk: true, collaborationMode, directive })
  appendChatFirstAlignmentSection(lines, input.project)
  if (!isNativeOrchestrator) {
    appendDynamicChatFirstNudgeSection(lines, input.project, input.newCustomerEvents)
  }
  const frontdeskOfficeToolHint = buildBinaryOfficeToolHintLine(input.newCustomerEvents, input.syncResult)
  if (frontdeskOfficeToolHint) lines.push('', frontdeskOfficeToolHint)

  const runtimeConstraints: string[] = []
  if (isConsultPrePayment) {
    runtimeConstraints.push(
      `- **Consult Gate**: Consult upload is locked — clarify scope and post \`approval_gate\` \`${defaultApproveLabel}\` when ready; do not dispatch heavy work until unlocked.`,
    )
  }
  if (isMeteredBilling) {
    runtimeConstraints.push('- **Billing Guard**: Metered compute billing is active — never claim "内测期免费" or "免费 ¥0".')
  }
  const queuedCustomerTextSeqs = input.newCustomerEvents
    .filter((e) => e.actor.role === 'customer' && e.payload.kind === 'text')
    .map((e) => `#${e.seq}`)
  if (isNativeOrchestrator) {
    const relaySuffix =
      effectiveStudioRunning && !isChatFirst ? ` (mid-flight tweaks -> \`${notesPath}\`)` : ''
    const quoteSuffix =
      queuedCustomerTextSeqs.length >= 2
        ? `; quote \`replyToSeq\` (${queuedCustomerTextSeqs.join(', ')})`
        : ''
    const dispatchClause =
      isChatFirst || isConsultPrePayment
        ? 'Background specialist dispatch (`container_dispatch_specialist`) is paused until alignment/confirmation'
        : `Dispatch background specialists via \`container_dispatch_specialist\`${relaySuffix}`
    runtimeConstraints.push(
      `- **MCP Boundaries**: ${dispatchClause}; cross-space/peer messaging via \`container_mesh_send\`${quoteSuffix}.`,
    )
    runtimeConstraints.push(ORCHESTRATOR_ZERO_LEAK_RULE)
  } else {
    if (!isConsultPrePayment && !isChatFirst) {
      if (!isResuming) {
        runtimeConstraints.push(
          `- **Studio Handoff**: Reply fast in chat and dispatch heavy work via \`container_dispatch_specialist\` (fallback \`${dispatchPath}\`; relay mid-flight tweaks to \`${notesPath}\` while studio is running); quote \`replyToSeq\` for >=2 queued or delayed replies and pass \`fileReceipts\` for files read/written.`,
        )
      } else {
        const relayPart = effectiveStudioRunning ? `; relay tweaks to \`${notesPath}\`` : ''
        const quotePart =
          queuedCustomerTextSeqs.length >= 2
            ? `; quote \`replyToSeq\` (${queuedCustomerTextSeqs.join(', ')})`
            : '; quote `replyToSeq` if delayed'
        runtimeConstraints.push(
          `- **Studio Handoff**: Reply fast; dispatch heavy work via \`container_dispatch_specialist\`${relayPart}${quotePart}.`,
        )
      }
    } else if (effectiveStudioRunning && !isChatFirst) {
      runtimeConstraints.push(`- **Mid-Flight Studio Relay**: Append urgent mid-flight tweaks to \`${notesPath}\`.`)
    }
    const serviceGuideHint = !isResuming ? formatCustomerServiceGuideHintLine(input.sandboxDir) : null
    if (serviceGuideHint) runtimeConstraints.push(serviceGuideHint)
    runtimeConstraints.push(
      ...buildFrontdeskAlignmentRhythmLines({ isResuming, isConsultPrePayment, isChatFirst }),
    )
  }
  const frontdeskVaultHint = !isResuming ? formatVaultAssetsHintLine(input.sandboxDir) : null
  if (frontdeskVaultHint) runtimeConstraints.push(frontdeskVaultHint)
  if (runtimeConstraints.length > 0) lines.push('', ...runtimeConstraints)

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('', '## Operator Instructions', input.customInstructions.trim())
  }

  appendDualPoolNoticeSection(lines, input.project)
  appendEntitlementNoticeSection(lines, input.entitlementNotice)
  appendImSenderContextSection(lines, input.imSenderContext)
  lines.push('', 'Complete this turn and exit immediately without calling `container_wait_reply`.')
  return `${lines.join('\n')}\n`
}

/** Lane 2 Asynchronous Background Studio Worker prompt builder (thin operational envelope). */
export function buildWorkerPrompt(input: {
  container: ContainerDefinition | null
  agentProfile?: BridgeAgentProfileResponse | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  dispatch: StudioDispatchRequest
  studioNotes: string
  conversationId: string | null
  handoffContext?: HandoffContextResponse | null
  customInstructions: string | null
  collaborationMode?: CollaborationMode
  entitlementNotice?: string | null
  scopedUserPreferences?: string | null
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const isCloudMode = Boolean(input.syncResult.cloudMode)
  const effectiveCollaborationMode =
    input.collaborationMode ?? input.dispatch.collaborationMode ?? 'teamwork'
  const notesPath = path.join(input.sandboxDir, STUDIO_NOTES_FILENAME)
  const { isMeteredBilling } = resolveBillingFlags(input.container, input.project)

  lines.push(isResuming ? '# Studio Worker Turn Envelope (Lane 2)' : '# Background Studio Worker Turn (Lane 2)', '')
  lines.push(`- Project ID: \`${input.project.id}\` | Status: \`${input.project.status}\` (${isResuming ? 'warm resume' : 'new worker session'})`)
  if (input.project.currentStageId) lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  if (input.project.activeHoldId) lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)

  if (!isResuming) {
    lines.push(`- Project Title: ${input.project.title}`)
    lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
    lines.push(
      `- Synced Files: ${input.syncResult.downloaded.length} new, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} Vault items`,
    )
  }
  appendDownloadedDeltaLines(lines, input.syncResult, isCloudMode)

  if (!isResuming) {
    appendWorkspaceSpaceMapSection(lines, input.syncResult)
    appendStarterTemplatePromptSection(lines, input.project, 'worker')
  }

  lines.push('', '## Dispatched Studio Assignment', `- Task Type: \`${input.dispatch.taskType}\``)
  if (input.dispatch.dispatchId) lines.push(`- Dispatch ID: \`${input.dispatch.dispatchId}\``)
  if (input.dispatch.waveId) lines.push(`- Wave ID: \`${input.dispatch.waveId}\``)
  if (input.dispatch.specialistRole) lines.push(`- Specialist Role: \`${input.dispatch.specialistRole}\``)
  if (input.dispatch.workItemId) lines.push(`- Work Item ID: \`${input.dispatch.workItemId}\``)
  if (input.dispatch.targetScope) lines.push(`- Assigned Disjoint Target Scope: \`${input.dispatch.targetScope}\``)
  const cleanDispatchFocus = sanitizeDispatchFocus(input.dispatch.focus)
  if (cleanDispatchFocus) lines.push(`- Agreed Focus: ${cleanDispatchFocus}`)
  if (input.dispatch.previewProjectId) lines.push(`- Target Preview Project ID: \`${input.dispatch.previewProjectId}\``)
  if (input.dispatch.moduleId) {
    lines.push(
      `- Target Module Anchor: \`${input.dispatch.moduleId}\`${input.dispatch.sectionTitle ? ` (${input.dispatch.sectionTitle})` : ''}`,
    )
  }
  if (input.dispatch.annotationIds && input.dispatch.annotationIds.length > 0) {
    lines.push(`- Target Annotation IDs: ${input.dispatch.annotationIds.join(', ')}`)
  }
  lines.push(`- Requested At: ${input.dispatch.requestedAt}`)
  if (input.dispatch.source) lines.push(`- Dispatch Source: \`${input.dispatch.source}\``)
  if (input.dispatch.triggerEventSeqs && input.dispatch.triggerEventSeqs.length > 0) {
    lines.push(`- Trigger Event Seqs: ${input.dispatch.triggerEventSeqs.join(', ')}`)
  }
  lines.push(`- Brief: ${input.dispatch.summary}`)

  if (input.studioNotes.trim().length > 0) {
    lines.push('', '## Mid-Flight Customer Notes', input.studioNotes.trim())
  }
  if (!isResuming && input.container) appendContainerContextLines(lines, input.container)
  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('', '## Project Intake Data', '```json', JSON.stringify(input.project.intakeData, null, 2), '```')
  }
  if (!isResuming && input.handoffContext) {
    lines.push(...formatCloudHandoffContextSection(input.handoffContext))
  }
  // Workers NEVER receive full USER_MEMORY by default; only explicitly task-scoped excerpts when supplied.
  lines.push(...formatWorkerScopedPreferencesSection(input.scopedUserPreferences))

  appendCollaborationModeSection(lines, effectiveCollaborationMode)
  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('', '## Operator Instructions', input.customInstructions.trim())
  }
  appendEntitlementNoticeSection(lines, input.entitlementNotice)

  const workerRules: string[] = []
  if (input.dispatch.taskType === 'assemble') {
    workerRules.push(
      '- **Wave Assembler**: Merge specialist outputs cleanly, publish via `container_publish_deliverables`, and resolve handled annotations.',
    )
  } else if (input.dispatch.wavePhase === 'qa') {
    const waveId = input.dispatch.waveId ? sanitizeSegment(input.dispatch.waveId) : 'wave'
    const verdictPath = path.join(input.sandboxDir, `${QA_VERDICT_FILE_PREFIX}${waveId}.json`)
    workerRules.push(
      `- **Independent Pre-Delivery QA**: Audit strictly for evidence-backed defects (zero nitpick loops, bounded 1–2 rounds). If genuine \`BLOCKER\`/\`MAJOR\` defects exist, write \`${verdictPath}\` with \`{"outcome":"rejected","targetRole":"...","issueSummary":"...","rewriteInstruction":"..."}\`; otherwise report \`verified\`.`,
    )
  } else if (input.dispatch.targetScope) {
    workerRules.push(
      `- **Disjoint Scope**: Write outputs ONLY under \`${input.dispatch.targetScope}\` so parallel specialists never collide.`,
    )
  }
  const workerFocusRule = buildWorkerDispatchFocusLine(input.dispatch)
  if (workerFocusRule) workerRules.push(workerFocusRule)
  const workerOfficeToolHint = buildBinaryOfficeToolHintLine([], input.syncResult)
  if (workerOfficeToolHint) workerRules.push(workerOfficeToolHint)
  const workerVaultHint = !isResuming ? formatVaultAssetsHintLine(input.sandboxDir) : null
  if (workerVaultHint) workerRules.push(workerVaultHint)
  workerRules.push(
    `- **Mid-Flight Notes & Exit**: Check \`${notesPath}\` if present; zero internal paths/IDs/role slugs${isMeteredBilling ? ' and no false free-trial claims' : ''}; exit immediately without calling \`container_wait_reply\`.`,
  )
  lines.push('', ...workerRules)
  return `${lines.join('\n')}\n`
}

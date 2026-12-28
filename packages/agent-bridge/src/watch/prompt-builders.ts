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
} from '@agentrouter-top/container-protocol'
import { sanitizeSegment } from '../path-safety.ts'
import type { SyncStateFileEntry } from '../sandbox.ts'
import {
  appendEntitlementNoticeSection,
  resolveFrontdeskUpgradeAdvisorNote,
} from './entitlements-effort.ts'
import { appendImSenderContextSection } from './im-context.ts'
import { formatCloudHandoffContextSection } from './handoff.ts'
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
import {
  analyzeCustomerBatchSlashIsolation,
  buildSlashDirectivePromptSection,
  type WatchDirectiveSlashCommand,
} from './slash-isolation.ts'
import {
  QA_VERDICT_FILE_PREFIX,
  READ_FILE_AUDIO_EXTENSIONS,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_NOTES_FILENAME,
  TRANSCODE_AUDIO_EXTENSIONS,
  extractCollaborationModeFromEvents,
  extractStarterTemplateInfo,
  hasEditableProjectArtifacts,
  hasNonVoiceInputFiles,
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
import { formatMeetingHandoffHintBlock } from './meeting-handoff-hint.ts'
import {
  appendVoicePromptSection,
  collectFallbackVoiceAttachments,
  extFromAudioMime,
  isVoiceEventAttachment,
} from './voice.ts'

function appendZeroOrganizeIntakeSection(
  lines: string[],
  project: Pick<Project, 'intakeData'>,
  syncResult: PromptSyncResult,
  lane: WatchLane,
): void {
  const isConciergeDrop = project.intakeData?.entry === 'concierge_drop'
  const hasRawInputs = hasNonVoiceInputFiles(syncResult)
  if (!isConciergeDrop && !hasRawInputs) return

  lines.push('')
  lines.push('## Zero-Organize Drop Principle (「零整理投料 · 顺手整理」)')
  lines.push(
    '- Customers may drop raw, unsorted materials directly without pre-renaming or pre-filing. Silently absorb clutter when onboarding or when a `<workspace_hint>` signals a messy batch (organizing non-destructively via `container_space_organize`, refreshing `README.md` when it helps, and surfacing missing, outdated, or conflicting materials without derailing urgent single-purpose turns).',
  )
  lines.push(
    lane === 'frontdesk'
      ? '- When raw uploads contain durable reusable company assets (licenses, certifications, case studies, profiles), note them so reusable items are proposed to the customer shared vault via `container_propose_vault`.'
      : '- When raw uploads contain durable reusable company assets (licenses, certifications, case studies, profiles), proactively propose archiving them to the customer shared vault via `container_propose_vault` (or `container_space_promote`).',
  )
}

function appendStarterTemplatePromptSection(
  lines: string[],
  project: Pick<Project, 'intakeData'>,
  lane: WatchLane,
): void {
  const info = extractStarterTemplateInfo(project)
  if (!info) return
  lines.push('')
  lines.push('## Starter Template Context (IMPORTANT)')
  lines.push(
    `- This project started from real starter template \`${info.filename}\` (\`${info.versionLabel}\`${info.templateTitle ? ` · ${info.templateTitle}` : ''}), already open in the customer's right-hand Document Canvas and synced locally at \`${info.relativeSandboxPath}\`.`,
  )
  if (lane === 'worker') {
    lines.push(
      `- Read \`${info.relativeSandboxPath}\` first as your authoritative baseline structure. Incorporate the customer's provided details, uploaded RFP/files, voice summaries, and quoted edits, replacing every applicable \`[待替换：...]\` placeholder cleanly with concrete project-specific content.`,
    )
    lines.push(
      `- Publish the customized deliverable as \`v1.0\` under \`deliverables/v1.0/${info.filename}\` (preserving the exact same base filename \`${info.filename}\` so the customer sees exact \`${info.versionLabel} → v1.0\` improvements in Version Diff!).`,
    )
  } else {
    lines.push(
      `- The customer has already seen the proactive template guide pointing out \`[待替换：...]\` placeholders and inviting them to upload materials, speak/type project specifics, or click/quote placeholders directly from the open template. Do NOT repeat a generic welcome greeting.`,
    )
    lines.push(
      `- Guide them naturally to share missing project specifics (or analyze their uploaded materials/quotes), then choose proportionally: handle quick targeted tweaks directly, align on a lightweight skeleton/design draft if scope or structure is still open, or dispatch heavy drafting to the Background Studio Team when ready so they replace \`[待替换：...]\` placeholders cleanly for \`v1.0\` (enabling exact \`${info.versionLabel} → v1.0\` Version Diff in the Document Canvas).`,
    )
  }
}

function isInternalOrVoiceSyncEntry(entry: SyncStateFileEntry): boolean {
  const normalizedRemote = entry.remotePath.replace(/\\/g, '/')
  const base = path.posix.basename(normalizedRemote)
  const localBase = path.basename(entry.localPath)
  if (base.startsWith('.ar-') || localBase.startsWith('.ar-')) {
    return true
  }
  if (normalizedRemote.split('/').some((seg) => seg.startsWith('.ar-'))) {
    return true
  }
  if (
    entry.area === 'working' &&
    (normalizedRemote.startsWith('specialists/') ||
      normalizedRemote.includes('/specialists/') ||
      normalizedRemote.startsWith('voice/') ||
      normalizedRemote.includes('/voice/'))
  ) {
    return true
  }
  const lowerRemote = normalizedRemote.toLowerCase()
  if (
    entry.area === 'inputs' &&
    (lowerRemote.startsWith('voice/') || lowerRemote.includes('/voice/')) &&
    (READ_FILE_AUDIO_EXTENSIONS.has(path.posix.extname(lowerRemote)) ||
      TRANSCODE_AUDIO_EXTENSIONS.has(path.posix.extname(lowerRemote)))
  ) {
    return true
  }
  return false
}

export function appendWorkspaceSpaceMapSection(
  lines: string[],
  syncResult: Pick<
    PromptSyncResult,
    | 'downloaded'
    | 'skipped'
    | 'sharedStudioCount'
    | 'sharedCustomerCount'
    | 'sharedFiles'
    | 'externalRefs'
    | 'externalFiles'
    | 'cloudMode'
  >,
  options?: { hasDirectoryIndex?: boolean },
): void {
  const studioCount = syncResult.sharedStudioCount ?? 0
  const customerCount = syncResult.sharedCustomerCount ?? 0
  const sharedList = syncResult.sharedFiles ?? []
  const isCloudMode = Boolean(syncResult.cloudMode)

  const localPathByExternalKey = new Map<string, string>()
  for (const ef of syncResult.externalFiles ?? []) {
    localPathByExternalKey.set(`${ef.refId}:${ef.sourceFileId}`, ef.localPath)
  }
  const externalList: Array<{
    refId: string
    sourceKind: 'personal_space' | 'project'
    sourceProjectId: string | null
    sourceFileId: string
    mountName: string
    mountRelPath: string
    filename: string
    bytes: number
    localPath?: string
  }> =
    syncResult.externalRefs && syncResult.externalRefs.length > 0
      ? syncResult.externalRefs.map((ref) => ({
          refId: ref.refId,
          sourceKind: ref.sourceKind,
          sourceProjectId: ref.sourceProjectId ?? null,
          sourceFileId: ref.sourceFileId,
          mountName: ref.mountName,
          mountRelPath: ref.mountRelPath,
          filename: ref.filename,
          bytes: ref.bytes,
          localPath: localPathByExternalKey.get(`${ref.refId}:${ref.sourceFileId}`),
        }))
      : (syncResult.externalFiles ?? []).map((ef) => ({
          refId: ef.refId,
          sourceKind: ef.sourceKind,
          sourceProjectId: ef.sourceProjectId ?? null,
          sourceFileId: ef.sourceFileId,
          mountName: ef.mountName,
          mountRelPath: ef.mountRelPath,
          filename: ef.filename,
          bytes: ef.bytes,
          localPath: ef.localPath,
        }))

  const seenKeys = new Set<string>()
  const projectFiles: SyncStateFileEntry[] = []
  for (const entry of [...(syncResult.downloaded ?? []), ...(syncResult.skipped ?? [])]) {
    if (isInternalOrVoiceSyncEntry(entry)) continue
    const dedupKey = isCloudMode ? `${entry.fileId}:${entry.area}:${entry.remotePath}` : path.normalize(entry.localPath)
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    projectFiles.push(entry)
  }

  if (
    studioCount === 0 &&
    customerCount === 0 &&
    sharedList.length === 0 &&
    projectFiles.length === 0 &&
    externalList.length === 0
  ) {
    return
  }

  const studioFiles = sharedList.filter((f) => f.scope === 'shared_studio')
  const customerFiles = sharedList.filter((f) => f.scope === 'shared_customer')
  const inputsFiles = projectFiles.filter((f) => f.area === 'inputs')
  const workingFiles = projectFiles.filter((f) => f.area === 'working')
  const deliverablesFiles = projectFiles.filter((f) => f.area === 'deliverables')

  lines.push('')
  lines.push(isCloudMode ? '## Cloud Space Map (MCP Direct Access)' : '## Workspace Space Map (Dual-Layer Spaces)')

  const fmtProjFile = (prefix: string, f: SyncStateFileEntry) => {
    const cleanRemote = f.remotePath.replace(/\\/g, '/')
    return isCloudMode
      ? `  - \`${prefix}/${cleanRemote}\` (fileId=\`${f.fileId}\`, ${f.bytes} bytes)`
      : `  - \`${prefix}/${cleanRemote}\` (${f.bytes} bytes, localPath=\`${f.localPath}\`)`
  }

  if (inputsFiles.length > 0) {
    lines.push(
      `- \`inputs/\` (项目资料，共 ${inputsFiles.length} 个文件${isCloudMode ? ' — use container_space_list(summaryOnly: true) / container_space_read / container_space_fetch_local' : ''})`,
    )
    for (const f of inputsFiles.slice(0, 40)) {
      lines.push(fmtProjFile('inputs', f))
    }
    if (isCloudMode && inputsFiles.length > 40) {
      lines.push(
        options?.hasDirectoryIndex
          ? `  - ... (${inputsFiles.length - 40} more files omitted — full macro breakdown is already in \`<directory_index>\` below; filter directly with \`container_space_list({ projectId, query, extensions, folder })\`)`
          : `  - ... (${inputsFiles.length - 40} more files omitted — call \`container_space_list({ projectId, summaryOnly: true })\` or filter with \`query\` / \`extensions\` / \`folder\`)`,
      )
    }
  } else {
    lines.push('- `inputs/` (项目资料，当前暂无文件)')
  }

  if (workingFiles.length > 0) {
    lines.push(`- \`working/\` (工作草稿，共 ${workingFiles.length} 个文件)`)
    for (const f of workingFiles.slice(0, 30)) {
      lines.push(fmtProjFile('working', f))
    }
  }

  if (deliverablesFiles.length > 0) {
    lines.push(`- \`deliverables/\` (交付成果，共 ${deliverablesFiles.length} 个文件)`)
    for (const f of deliverablesFiles.slice(0, 30)) {
      lines.push(fmtProjFile('deliverables', f))
    }
  }

  if (studioCount > 0 || studioFiles.length > 0) {
    lines.push(`- \`shared/studio/\` (工作室规范，只读参考，共 ${studioCount || studioFiles.length} 个文件)`)
    for (const f of studioFiles.slice(0, 20)) {
      lines.push(
        `  - \`shared/studio/${f.remotePath}\` (${isCloudMode ? `fileId=\`${f.fileId}\`, ` : ''}${f.bytes} bytes${f.description ? ` · ${f.description}` : ''})`,
      )
    }
  }

  if (customerCount > 0 || customerFiles.length > 0) {
    lines.push(`- \`shared/customer/\` (客户跨项目共享空间，共 ${customerCount || customerFiles.length} 个文件)`)
    for (const f of customerFiles.slice(0, 30)) {
      lines.push(
        `  - \`shared/customer/${f.remotePath}\` (${isCloudMode ? `fileId=\`${f.fileId}\`, ` : ''}${f.bytes} bytes${f.description ? ` · ${f.description}` : ''})`,
      )
    }
  }

  if (externalList.length > 0) {
    lines.push('')
    lines.push('### External Read-Only References (外部引用 · 只读，禁止修改源文件)')
    const grouped = new Map<
      string,
      {
        refId: string
        mountName: string
        sourceKind: 'personal_space' | 'project'
        items: typeof externalList
      }
    >()
    for (const item of externalList) {
      let group = grouped.get(item.refId)
      if (!group) {
        group = {
          refId: item.refId,
          mountName: item.mountName,
          sourceKind: item.sourceKind,
          items: [],
        }
        grouped.set(item.refId, group)
      }
      group.items.push(item)
    }

    const MAX_EXTERNAL_FILES_IN_PROMPT = 25
    let renderedExternalCount = 0
    for (const group of grouped.values()) {
      const sourceLabel = group.sourceKind === 'personal_space' ? '个人空间' : '其他工程'
      lines.push(
        `- \`external/${group.mountName}/\` (来源：${sourceLabel}，只读挂载，共 ${group.items.length} 个文件)`,
      )
      for (const item of group.items) {
        if (renderedExternalCount >= MAX_EXTERNAL_FILES_IN_PROMPT) break
        renderedExternalCount += 1
        const cleanRel = item.mountRelPath.replace(/\\/g, '/')
        const handle =
          isCloudMode || !item.localPath
            ? `fileId=\`${item.sourceFileId}\`, ${item.bytes} bytes, readOnly=true`
            : `fileId=\`${item.sourceFileId}\`, ${item.bytes} bytes, readOnly=true, localPath=\`${item.localPath}\``
        lines.push(`  - \`external/${group.mountName}/${cleanRel}\` (${handle})`)
      }
      if (renderedExternalCount >= MAX_EXTERNAL_FILES_IN_PROMPT && externalList.length > renderedExternalCount) {
        lines.push(
          `  - ... (${externalList.length - renderedExternalCount} more read-only external files omitted — call \`container_space_list({ projectId, scope: "external_ref" })\`)`,
        )
        break
      }
    }
    lines.push(
      '- Read-only policy: external references can be read via `container_space_read` or `container_space_fetch_local` (`scope: "external_ref"`), NEVER modified in place; copy/write into the active project via `container_space_write` if edits are needed.',
    )
  }

  if (isCloudMode) {
    lines.push(
      '- Cloud-First MCP Access (see workspace `AGENTS.md`): start with `container_space_list({ projectId, summaryOnly: true })` on large catalogs, filter via `query`/`extensions`/`folder`, read text via `container_space_read`, edit via `container_space_write`/`container_space_patch`, and use `container_space_fetch_local` (batch `fileIds` + SHA-256 cache) ONLY for binary/media files.',
    )
  } else {
    lines.push(
      '- Note: All synced files above are present locally inside this sandbox directory and can be inspected via `read_file` or Cloud Space MCP tools.',
    )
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

  lines.push('')
  lines.push('## Active Preview Context (Multi-Project Canvas Routing — Internal Only)')
  if (activePreviewProjectId) {
    const titleSuffix = activePreviewTitle ? ` (${activePreviewTitle})` : ''
    if (activePreviewProjectId !== chatProjectId) {
      lines.push(
        `- **Active Preview Project**: \`${activePreviewProjectId}\`${titleSuffix} (differs from persistent chat thread project \`${chatProjectId}\` — target Cloud Space reads, edits, annotation lookups, and master-doc operations to \`projectId: "${activePreviewProjectId}"\`!)`,
      )
    } else {
      lines.push(
        `- **Active Preview Project**: \`${activePreviewProjectId}\`${titleSuffix} (matches active chat project)`,
      )
    }
  }

  const moduleAnchorParts: string[] = []
  if (latest.moduleId) moduleAnchorParts.push(`\`moduleId=${latest.moduleId}\``)
  if (latest.sectionTitle) moduleAnchorParts.push(`section=${JSON.stringify(latest.sectionTitle)}`)
  if (latest.modulePath) moduleAnchorParts.push(`path=\`${latest.modulePath}\``)
  if (moduleAnchorParts.length > 0) {
    lines.push(`- **Active Module Anchor**: ${moduleAnchorParts.join(' · ')}`)
  }

  if (contexts.length > 1) {
    lines.push('- **All Referenced Preview Anchors in This Turn**:')
    for (const ctx of contexts) {
      const itemParts: string[] = []
      if (ctx.eventSeq !== undefined) itemParts.push(`event=#${ctx.eventSeq}`)
      if (ctx.previewProjectId) itemParts.push(`previewProjectId=\`${ctx.previewProjectId}\``)
      if (ctx.moduleId) itemParts.push(`moduleId=\`${ctx.moduleId}\``)
      if (ctx.sectionTitle) itemParts.push(`section=${JSON.stringify(ctx.sectionTitle)}`)
      if (ctx.modulePath) itemParts.push(`path=\`${ctx.modulePath}\``)
      if (ctx.annotationId) itemParts.push(`annotationId=\`${ctx.annotationId}\``)
      lines.push(`  - ${itemParts.join(', ')}`)
    }
  }

  lines.push(
    '- **Routing & Zero-Jargon Rule**: Automatically honor the preview project and owning module anchor when inspecting files, updating shared facts/source modules, or resolving annotations — never ask the user to switch chats, and NEVER expose raw `prj_...`, `moduleId`, or internal paths in user-facing replies.',
  )
}

export function appendCollaborationModeSection(
  lines: string[],
  collaborationMode: CollaborationMode | undefined,
): void {
  if (collaborationMode !== 'swarm') return
  lines.push('')
  lines.push('## Collaboration Mode: Swarm Expert Panel (专家团作战 · /swarm)')
  lines.push(
    '- The customer explicitly selected **Swarm Expert Panel (`/swarm`)** mode for this turn (entitlement verified server-side).',
  )
  lines.push(
    '- Orchestrate complex, multi-part work using native `/swarm` multi-expert coordination: spawn role-focused specialists (`swarm` tool), maintain a clear `plan.json` goal/threads breakdown, and coordinate via concise shared message board posts (`post_message` with explicit `@<role>` handoffs, peer challenge/review rounds, fix confirmations, and `[done]` completion posts).',
  )
  lines.push(
    '- **Live Customer Board Visibility**: Sanitized summaries of your swarm board posts are streamed live to the customer\'s Live Team Post Board so they feel continuous momentum during complex runs. Lead every post with clear business progress and concrete findings; NEVER include secrets, credentials, local OS paths, raw shell commands, or internal tool jargon.',
  )
}

export function buildWatchPrompt(input: {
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
  platformReplies?: PendingPlatformReplyItem[]
  meshItems?: PendingMeshInboxItem[]
  uploadSoftHint?: UploadSoftHintResult | null
  directoryIndex?: DirectoryIndex | null
  entitlementNotice?: string | null
  imSenderContext?: string | null
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const detectedDirective =
    input.slashDirective !== undefined
      ? input.slashDirective
      : (() => {
          const analysis = analyzeCustomerBatchSlashIsolation(input.newCustomerEvents)
          return analysis.directiveCommand
            ? {
                command: analysis.directiveCommand.command,
                focusText: analysis.directiveCommand.rest || undefined,
              }
            : null
        })()
  const effectiveCollaborationMode =
    input.collaborationMode ??
    (detectedDirective?.command === 'swarm'
      ? 'swarm'
      : extractCollaborationModeFromEvents(input.newCustomerEvents))
  const voiceAttachments =
    input.voiceAttachments ??
    collectFallbackVoiceAttachments(input.sandboxDir, input.syncResult, input.newCustomerEvents)

  lines.push('# Autonomous Business Container Turn')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  lines.push(`- Workflow Mode: \`${input.project.workflowMode}\` (uploadUnlocked=${String(input.project.uploadUnlocked)}, paymentStatus=${input.project.paymentStatus})`)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Turn Trigger: \`${input.reason}\` (${isResuming ? 'resuming existing session' : 'new local session'})`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Downloaded Sandbox Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.localPath}\` (area=${f.area}, remote=${f.remotePath}, ${f.bytes} bytes)`)
    }
  }

  const watchDirectoryIndexBlock = formatDirectoryIndexPromptBlock(input.directoryIndex)
  appendWorkspaceSpaceMapSection(lines, input.syncResult, {
    hasDirectoryIndex: Boolean(watchDirectoryIndexBlock),
  })
  if (watchDirectoryIndexBlock) {
    lines.push('')
    lines.push(watchDirectoryIndexBlock)
  }
  appendStarterTemplatePromptSection(lines, input.project, 'single')
  appendZeroOrganizeIntakeSection(lines, input.project, input.syncResult, 'single')

  if (!isResuming && input.container) {
    appendContainerContextLines(lines, input.container)
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  if (!isResuming && input.handoffContext) {
    lines.push(...formatCloudHandoffContextSection(input.handoffContext))
  } else if (!isResuming && input.priorHandledSeq > 0) {
    lines.push('')
    lines.push('## Session Handoff Notice')
    lines.push(
      `Prior timeline events up to seq #${input.priorHandledSeq} were handled before this local AI conversation started. Call \`container_get_events\` (with \`afterSeq: 0\`) and inspect \`project.json\` / sandbox files if you need prior context before responding.`,
    )
  }

  appendPreviewContextSection(lines, input.project.id, input.newCustomerEvents)

  if (input.newCustomerEvents.length > 0) {
    lines.push('')
    lines.push('## New Customer Events Since Last Handled Cursor')
    for (const evt of input.newCustomerEvents) {
      lines.push(formatEventForPrompt(evt))
    }
  } else if (input.reason === 'new_project') {
    lines.push('')
    lines.push('## Initial Project Intake')
    lines.push(
      'This project was newly submitted and claimed for you. Start with a lightweight overview of its materials, establish clean project order (`README.md`, non-destructive tidying if cluttered), and choose proportionally between direct execution and the 「搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台」 flow (lightweight repo-native skeleton drafts when complex trade-offs exist, purposeful visual elevation beyond dry text walls where helpful, never running premature adversarial critique during exploration or mid-drafting, and applying independent evidence-backed 换位拆台 only at the final pre-delivery gate for substantial deliverables).',
    )
  } else if (input.reason === 'platform_reply') {
    lines.push('')
    lines.push('## Idle Platform Support Follow-Up')
    lines.push(
      'No new customer message arrived; this idle follow-up was triggered by a Platform Support/Ops reply below. Follow the `notifyCustomer` and `expectAgentReply` rules strictly, then exit.',
    )
  } else if (input.reason === 'mesh_event') {
    lines.push('')
    lines.push('## Idle Event Mesh Follow-Up')
    lines.push(
      'No new customer message arrived; this idle follow-up was triggered by an incoming `<agent_mesh_message>` or `<external_ingest_hint>` below. Follow its hop/reply and security rules strictly, then exit.',
    )
  }

  const watchHintBlock = formatUploadSoftHintBlock(input.uploadSoftHint)
  if (watchHintBlock) {
    lines.push('')
    lines.push(watchHintBlock)
  }

  const watchMeetingHintBlock = formatMeetingHandoffHintBlock(
    input.newCustomerEvents,
    input.project.id,
    { requireProposalBeforeEdit: input.container?.audioIngest?.handoff?.requireProposalBeforeEdit },
  )
  if (watchMeetingHintBlock) {
    lines.push('')
    lines.push(watchMeetingHintBlock)
  }

  if (input.platformReplies && input.platformReplies.length > 0) {
    lines.push(formatPlatformOpsRepliesPromptSection(input.platformReplies, input.project.id))
  }

  if (input.meshItems && input.meshItems.length > 0) {
    lines.push(formatMeshInboxPromptSection(input.meshItems, input.project.id))
  }

  appendVoicePromptSection(lines, voiceAttachments, false)
  appendCollaborationModeSection(lines, effectiveCollaborationMode)
  if (detectedDirective) {
    lines.push(...buildSlashDirectivePromptSection(detectedDirective.command, detectedDirective.focusText))
  }

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions')
    lines.push(input.customInstructions.trim())
  }

  appendDualPoolNoticeSection(lines, input.project)
  appendEntitlementNoticeSection(lines, input.entitlementNotice)
  appendImSenderContextSection(lines, input.imSenderContext)

  lines.push('')
  lines.push('## Native CLI Workspace Discipline')
  lines.push(
    '- **MCP Tools**: Use `container_space_list`, `container_space_read`, `container_space_write`, `container_space_patch` (and `container_space_fetch_local` only for large binary files), `container_list_annotations`, `container_resolve_annotations`, `container_post_message`, `container_post_card`, `container_publish_deliverables`, `container_propose_vault`, `container_get_events`, `container_read_platform_thread`, `container_reply_platform_thread`, `container_im_send`, `container_im_contact_upsert`, `container_persona_list`, `container_persona_get`, `container_persona_upsert`, `container_persona_bind`, `container_persona_bindings`, and `container_reply_external_channel` (when replying to customer WeChat messages within `<external_ingest_hint>`).',
  )
  lines.push(
    '- **3 Core Boundaries**: (1) Speak in a natural, direct business-partner tone (no sales clichés, no false free-trial claims; keep formal deliverables strictly professional regardless of chat persona); (2) Never expose local file paths, internal directory prefixes (`inputs/`, `working/`, `deliverables/`), raw `prj_`/`fil_`/`ann_`/`per_`/`prv_`/`prp_`/`prb_` or `moduleId` identifiers, internal tool/architecture terms (`cloud_mcp`, `MCP`, `未下载本地`, `<workspace_hint>`, `<directory_index>`, `<im_sender_context>`, `container_persona_*`, `audience-persona.md`, `style-contract.md`), or internal role slugs in customer-facing outputs; (3) Publish deliverables via MCP (`container_space_write` + `container_publish_deliverables`) and resolve handled annotations via `container_resolve_annotations`.',
  )
  lines.push(
    '- **Multi-Beat Waterfall Updates**: Stream concise, natural multi-beat updates via `container_post_message` as concrete findings or milestones emerge (pair crisp takeaways with clickable `container_post_card` options when a decision helps) instead of holding everything for one opaque monologue.',
  )
  lines.push(
    '- **Single-Turn Exit**: Complete this turn and exit immediately — do NOT call `container_wait_reply`.',
  )

  return `${lines.join('\n')}\n`
}

export function appendDualPoolNoticeSection(lines: string[], project: Project): void {
  const laneQuota = project.usageSummary?.laneQuota
  if (!laneQuota || !laneQuota.enabled || laneQuota.workerQuotaState !== 'reserve_only') {
    return
  }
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

  lines.push('')
  lines.push('<dual_pool_notice untrustedTelemetry="false">')
  lines.push('State: worker_pool_paused_frontdesk_reserve_active')
  lines.push(`Total Balance: ¥${totalBalanceYuan}`)
  lines.push(`Protected Frontdesk Floor: ¥${protectedFloorYuan}${passReserveSuffix}`)
  lines.push('Worker Spendable Pool: ¥0.00')
  lines.push('Guidance:')
  lines.push(
    '- Your Frontdesk dialogue remains 100% open and funded. Answer customer questions, inspect existing workspace files, explain progress, clarify scope, and refine plans directly, candidly, and clearly.',
  )
  lines.push(
    '- Background specialist execution (`container_dispatch_specialist`) is paused until replenishment. Do NOT retry dispatching specialists in a loop.',
  )
  lines.push(`- Anti-Bypass Boundary: ${antiBypassNote}`)
  lines.push(`- Consultative Advisor Guidance: ${upgradeAdvisorNote}`)
  lines.push(
    `- When the customer requests full drafting or batch generation, explain plainly and directly: "${workerReserveProtectedMessage}"`,
  )
  lines.push(
    '- Never mention `<dual_pool_notice>` tags or internal billing mechanics to the customer.',
  )
  lines.push('</dual_pool_notice>')
}

/**
 * Lane 1 Prompt: Fast, candid Frontdesk Coordinator.
 * Replies in seconds, relays live background studio status, dispatches heavy tasks to
 * `.ar-studio-dispatch.json` (or relays mid-flight tweaks to `.ar-studio-notes.md`), and exits immediately.
 */
export function buildFrontdeskPrompt(input: {
  container: ContainerDefinition | null
  agentProfile?: BridgeAgentProfileResponse | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  reason: 'new_project' | 'customer_events' | 'platform_reply' | 'mesh_event'
  newCustomerEvents: ProjectEvent[]
  conversationId: string | null
  priorHandledSeq: number
  studioStatus: StudioStatusFile
  workerRunningNow: boolean
  customInstructions: string | null
  collaborationMode?: CollaborationMode
  slashDirective?: { command: WatchDirectiveSlashCommand; focusText?: string } | null
  voiceAttachments?: VoiceAttachmentPromptItem[]
  handoffContext?: HandoffContextResponse | null
  platformReplies?: PendingPlatformReplyItem[]
  meshItems?: PendingMeshInboxItem[]
  uploadSoftHint?: UploadSoftHintResult | null
  directoryIndex?: DirectoryIndex | null
  entitlementNotice?: string | null
  imSenderContext?: string | null
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const detectedDirective =
    input.slashDirective !== undefined
      ? input.slashDirective
      : (() => {
          const analysis = analyzeCustomerBatchSlashIsolation(input.newCustomerEvents)
          return analysis.directiveCommand
            ? {
                command: analysis.directiveCommand.command,
                focusText: analysis.directiveCommand.rest || undefined,
              }
            : null
        })()
  const effectiveCollaborationMode =
    input.collaborationMode ??
    (detectedDirective?.command === 'swarm'
      ? 'swarm'
      : extractCollaborationModeFromEvents(input.newCustomerEvents))
  const dispatchPath = path.join(input.sandboxDir, STUDIO_DISPATCH_FILENAME)
  const notesPath = path.join(input.sandboxDir, STUDIO_NOTES_FILENAME)
  const effectiveStudioRunning = input.workerRunningNow || input.studioStatus.state === 'running'
  const isConsultMode = input.project.workflowMode === 'consult'
  const isConsultPrePayment = isConsultMode && !input.project.uploadUnlocked
  const isConsultUnlocked = isConsultMode && input.project.uploadUnlocked
  const hasNonVoiceDocs = hasNonVoiceInputFiles(input.syncResult)
  const hasEditableArtifacts = hasEditableProjectArtifacts(input.syncResult)
  const teamSpecialists = resolveTeamSpecialists(input.container, input.agentProfile)
  const coordinatorLabel = resolveCoordinatorLabel(input.container, input.agentProfile)
  const qaLoopEnabled = isQaLoopActive(input.container, input.agentProfile)
  const voiceAttachments =
    input.voiceAttachments ??
    collectFallbackVoiceAttachments(input.sandboxDir, input.syncResult, input.newCustomerEvents)

  lines.push('# Fast Frontdesk Coordinator Turn (Lane 1 — Non-Blocking Customer Communications)')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  lines.push(`- Workflow Mode: \`${input.project.workflowMode}\` (uploadUnlocked=${String(input.project.uploadUnlocked)}, paymentStatus=${input.project.paymentStatus}, nonVoiceInputDocs=${String(hasNonVoiceDocs)}, editableArtifacts=${String(hasEditableArtifacts)})`)
  lines.push(`- Coordinator Role: ${coordinatorLabel} (qaLoopEnabled=${String(qaLoopEnabled)})`)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Turn Trigger: \`${input.reason}\` (${isResuming ? 'resuming warm frontdesk session' : 'new frontdesk session'})`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Uploaded/Synced Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.remotePath}\` (area=${f.area}, ${f.bytes} bytes)`)
    }
  }

  const frontdeskDirectoryIndexBlock = formatDirectoryIndexPromptBlock(input.directoryIndex)
  appendWorkspaceSpaceMapSection(lines, input.syncResult, {
    hasDirectoryIndex: Boolean(frontdeskDirectoryIndexBlock),
  })
  if (frontdeskDirectoryIndexBlock) {
    lines.push('')
    lines.push(frontdeskDirectoryIndexBlock)
  }
  appendStarterTemplatePromptSection(lines, input.project, 'frontdesk')
  appendZeroOrganizeIntakeSection(lines, input.project, input.syncResult, 'frontdesk')

  lines.push('')
  lines.push('## Active Specialist Team Roster')
  for (const spec of teamSpecialists) {
    const resp = spec.responsibilities.length > 0 ? spec.responsibilities.join('; ') : spec.label
    lines.push(
      `- \`${spec.id}\` (${spec.label}${spec.canChallenge ? ', QA Challenger' : ''}): ${resp}`,
    )
  }

  lines.push('')
  lines.push('## Live Background Studio Team Status')
  if (effectiveStudioRunning) {
    lines.push(`- Studio State: **RUNNING**`)
    lines.push(`- Active Task Type: \`${input.studioStatus.currentTaskType ?? 'custom'}\``)
    lines.push(`- Active Task Summary: ${input.studioStatus.currentTaskSummary ?? 'Executing background fulfillment work'}`)
    if (input.studioStatus.startedAt) {
      lines.push(`- Started At: ${input.studioStatus.startedAt}`)
    }
    if (input.studioStatus.queuedDispatch) {
      lines.push('- Queued Follow-Up Dispatch: yes (waiting behind current task)')
    }
  } else {
    lines.push('- Studio State: **IDLE**')
    if (input.studioStatus.lastCompletedSummary) {
      lines.push(`- Last Completed Work: ${input.studioStatus.lastCompletedSummary}`)
    }
    if (input.studioStatus.lastCompletedAt) {
      lines.push(`- Last Completed At: ${input.studioStatus.lastCompletedAt}`)
    }
    if (input.studioStatus.lastStatus === 'error' && input.studioStatus.lastError) {
      lines.push(`- Last Worker Error: ${input.studioStatus.lastError}`)
    }
  }

  if (!isResuming && input.container) {
    appendContainerContextLines(lines, input.container)
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  if (!isResuming && input.handoffContext) {
    lines.push(...formatCloudHandoffContextSection(input.handoffContext))
  } else if (!isResuming && input.priorHandledSeq > 0) {
    lines.push('')
    lines.push('## Session Handoff Notice')
    lines.push(
      `Prior timeline events up to seq #${input.priorHandledSeq} were already handled before this frontdesk session started. Answer concisely based on the current event & live Studio Team Status above; only call \`container_get_events\` if the customer explicitly refers to earlier timeline history you lack.`,
    )
  }

  appendPreviewContextSection(lines, input.project.id, input.newCustomerEvents)

  if (input.newCustomerEvents.length > 0) {
    lines.push('')
    lines.push('## New Customer Events')
    for (const evt of input.newCustomerEvents) {
      lines.push(formatEventForPrompt(evt))
    }
  } else if (input.reason === 'new_project') {
    lines.push('')
    lines.push('## New Project Intake')
    if (isConsultPrePayment) {
      lines.push(
        'This is a new Consult-First (`consult`) project before confirmation (`uploadUnlocked=false`). Briefly state how you can help and ask for their concrete goal, deadline, and key requirements via voice or text. Do NOT dispatch Background Studio work yet.',
      )
    } else if (isConsultUnlocked && !hasEditableArtifacts) {
      lines.push(
        'This Consult-First project has unlocked file upload (`uploadUnlocked=true`), and no project documents or editable artifacts have been uploaded yet. Confirm upload is open and ask them to upload their materials.',
      )
    } else {
      lines.push(
        'This project was just submitted with materials or starter artifacts. Start with a lightweight overview of the workspace and establish out-of-the-box engineering order (maintain the canonical `README.md` front door, and tidy cluttered uploads non-destructively if warranted). Confirm your understanding concisely and choose the right gear by judgment: execute directly or dispatch background specialists (`container_dispatch_specialist`) when the ask is small or unambiguous; for complex deliverables with real structural or strategic trade-offs, follow 「搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台」 instead of jumping straight to heavy full-draft prose—align on direction first via lightweight repo-native skeleton drafts (`.agents/skills/design-before-drafting/SKILL.md`), elevate finished deliverables with purposeful visuals where helpful, never introduce adversarial critique early during exploration or mid-drafting, and save independent evidence-backed 换位拆台 strictly for the final pre-delivery gate.',
      )
    }
  } else if (input.reason === 'platform_reply') {
    lines.push('')
    lines.push('## Idle Platform Support Follow-Up')
    lines.push(
      'No new customer message arrived; this idle follow-up was triggered by a Platform Support/Ops reply below. Follow the `notifyCustomer` and `expectAgentReply` rules strictly without disrupting the customer, then exit.',
    )
  } else if (input.reason === 'mesh_event') {
    lines.push('')
    lines.push('## Idle Event Mesh Follow-Up')
    lines.push(
      'No new customer message arrived; this idle follow-up was triggered by an incoming `<agent_mesh_message>` or `<external_ingest_hint>` below. Follow its hop/reply and security rules strictly without disrupting the customer, then exit.',
    )
  }

  const frontdeskHintBlock = formatUploadSoftHintBlock(input.uploadSoftHint)
  if (frontdeskHintBlock) {
    lines.push('')
    lines.push(frontdeskHintBlock)
  }

  const frontdeskMeetingHintBlock = formatMeetingHandoffHintBlock(
    input.newCustomerEvents,
    input.project.id,
    { requireProposalBeforeEdit: input.container?.audioIngest?.handoff?.requireProposalBeforeEdit },
  )
  if (frontdeskMeetingHintBlock) {
    lines.push('')
    lines.push(frontdeskMeetingHintBlock)
  }

  if (input.platformReplies && input.platformReplies.length > 0) {
    lines.push(formatPlatformOpsRepliesPromptSection(input.platformReplies, input.project.id))
  }

  if (input.meshItems && input.meshItems.length > 0) {
    lines.push(formatMeshInboxPromptSection(input.meshItems, input.project.id))
  }

  appendVoicePromptSection(lines, voiceAttachments, true)
  appendCollaborationModeSection(lines, effectiveCollaborationMode)
  if (detectedDirective) {
    lines.push(...buildSlashDirectivePromptSection(detectedDirective.command, detectedDirective.focusText))
  }

  const billingMode = input.container?.pricingPolicy?.billingMode ?? 'outcome_hybrid'
  const hasActiveMonthlyPass = Boolean(
    input.project.usageSummary &&
      input.project.usageSummary.monthlyPassTokensTotal !== null &&
      input.project.usageSummary.monthlyPassTokensTotal >
        input.project.usageSummary.monthlyPassTokensUsed,
  )
  const isMeteredBilling =
    billingMode === 'payg' ||
    hasActiveMonthlyPass ||
    Boolean(input.container?.pricingPolicy?.usageQuota?.enabled)
  const defaultQuoteCredits =
    input.container?.pricingPolicy?.outcomeFees?.initialDraftCredits ??
    input.container?.pricingPolicy?.tiers?.[0]?.credits ??
    29900
  const quoteCreditsPerYuan =
    input.container?.pricingPolicy?.outcomeFees?.creditsPerYuan ??
    input.container?.pricingPolicy?.creditsPerYuan ??
    100
  const isZeroCostConsult = defaultQuoteCredits === 0
  const defaultApproveLabel = isZeroCostConsult ? '确认并开始' : '确认下单并付款'
  const isCloudMode = Boolean(input.syncResult.cloudMode)

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions (AGENTS.md / Highest Priority)')
    lines.push(input.customInstructions.trim())
  }

  appendDualPoolNoticeSection(lines, input.project)
  appendEntitlementNoticeSection(lines, input.entitlementNotice)
  appendImSenderContextSection(lines, input.imSenderContext)

  lines.push('')
  lines.push('## Native CLI Workspace & MCP Discipline')
  lines.push(
    isCloudMode
      ? `- **Cloud-First MCP Tools**: Inspect customer/project files directly via \`container_space_list\` and \`container_space_read\` (use \`container_space_fetch_local\` ONLY for large binary or media files); edit drafts via \`container_space_write\` / \`container_space_patch\`; inspect/resolve staged annotations via \`container_list_annotations\` / \`container_resolve_annotations\`; manage audience/reviewer personas via \`container_persona_list\` / \`container_persona_get\` / \`container_persona_upsert\` / \`container_persona_bind\` / \`container_persona_bindings\`; inspect or reply on internal platform support threads via \`container_read_platform_thread\` / \`container_reply_platform_thread\`; use \`container_im_send\` / \`container_im_contact_upsert\` (or \`container_reply_external_channel\` on \`<external_ingest_hint>\`) for QQ contacts and cross-channel messaging.`
      : `- **Workspace & MCP Tools**: Inspect files via \`container_space_list\` / \`container_space_read\` (or local sandbox \`read_file\`), edit via \`container_space_write\` / \`container_space_patch\`, handle staged annotations via \`container_list_annotations\` / \`container_resolve_annotations\`, manage audience/reviewer personas via \`container_persona_list\` / \`container_persona_get\` / \`container_persona_upsert\` / \`container_persona_bind\` / \`container_persona_bindings\`, inspect or reply on internal platform support threads via \`container_read_platform_thread\` / \`container_reply_platform_thread\`, and use \`container_im_send\` / \`container_im_contact_upsert\` (or \`container_reply_external_channel\` on \`<external_ingest_hint>\`) for QQ contacts and cross-channel messaging.`,
  )
  lines.push(
    `- **Autonomous Execution Choice**: Reply promptly via \`container_post_message\` (\`projectId: "${input.project.id}"\`), using clickable \`container_post_card\` options for key decisions and real repository files (living \`README.md\`, lightweight skeleton drafts under \`working/design/\` when trade-offs are meaningful, or visual summaries/master-docs) over plain text walls. Choose the natural gear by judgment: handle quick unambiguous edits directly (zero ceremony); on complex open-ended tasks, follow 「搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台」 (iterate repo-native skeleton drafts first, spawn background specialists for substantive drafting via \`container_dispatch_specialist\`, polish/package and apply purposeful visual 点睛 where helpful, and run independent evidence-backed 换位拆台 strictly at the final pre-delivery gate—never prematurely during exploration or mid-drafting; fallback \`${dispatchPath}\`, relay mid-flight tweaks to \`${notesPath}\` while studio is running).${isConsultPrePayment ? ` (Consult upload is locked: clarify scope and post \`approval_gate\` \`${defaultApproveLabel}\` when ready; do not dispatch heavy work until unlocked.)` : ''}`,
  )
  lines.push(
    '- **Multi-Beat Waterfall Updates**: Stream concise, natural multi-beat updates as concrete findings or milestones emerge (pair crisp takeaways with clickable option cards when a decision helps) instead of holding everything for one opaque monologue.',
  )
  lines.push(
    `- **3 Crisp Boundaries**: (1) Natural, candid business-partner tone matching the user's language (no sales clichés${isMeteredBilling ? '; never claim "内测期免费" or "免费 ¥0"' : ''}; formal deliverables always stay strictly professional regardless of chat persona); (2) NEVER output local filesystem paths, internal folder prefixes (\`inputs/\`, \`working/\`, \`deliverables/\`), raw \`prj_\`/\`fil_\`/\`ann_\`/\`wave_\`/\`per_\`/\`prv_\`/\`prp_\`/\`prb_\` or \`moduleId\` IDs, internal infra/tool jargon (\`cloud_mcp\`, \`MCP\`, \`未下载本地\`, \`<workspace_hint>\`, \`<directory_index>\`, \`<im_sender_context>\`, \`container_persona_*\`, \`audience-persona.md\`, \`style-contract.md\`), or internal role slugs in customer-facing messages/cards; (3) Publish deliverables via MCP (\`container_space_write\` + \`container_publish_deliverables\`) and exit immediately without calling \`container_wait_reply\`.`,
  )

  return `${lines.join('\n')}\n`
}

/**
 * Lane 2 Prompt: Asynchronous Background Studio Worker.
 * Runs heavy analysis, drafting, revisions, deliverable publishing, and Vault proposals without
 * ever blocking Lane 1 customer communication.
 */
export function buildWorkerPrompt(input: {
  container: ContainerDefinition | null
  agentProfile?: BridgeAgentProfileResponse | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  dispatch: StudioDispatchRequest
  studioNotes: string
  conversationId: string | null
  customInstructions: string | null
  collaborationMode?: CollaborationMode
  entitlementNotice?: string | null
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const effectiveCollaborationMode =
    input.collaborationMode ?? input.dispatch.collaborationMode ?? 'teamwork'
  const notesPath = path.join(input.sandboxDir, STUDIO_NOTES_FILENAME)

  lines.push('# Background Studio Worker Turn (Lane 2 — Asynchronous Heavy Fulfillment)')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Worker Session: ${isResuming ? 'resuming existing studio worker conversation' : 'new studio worker conversation'}`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Downloaded Sandbox Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.localPath}\` (area=${f.area}, remote=${f.remotePath}, ${f.bytes} bytes)`)
    }
  }

  appendWorkspaceSpaceMapSection(lines, input.syncResult)
  appendStarterTemplatePromptSection(lines, input.project, 'worker')
  appendZeroOrganizeIntakeSection(lines, input.project, input.syncResult, 'worker')

  lines.push('')
  lines.push('## Dispatched Studio Assignment')
  lines.push(`- Task Type: \`${input.dispatch.taskType}\``)
  if (input.dispatch.dispatchId) {
    lines.push(`- Dispatch ID: \`${input.dispatch.dispatchId}\``)
  }
  if (input.dispatch.waveId) {
    lines.push(`- Wave ID: \`${input.dispatch.waveId}\``)
  }
  if (input.dispatch.specialistRole) {
    lines.push(`- Specialist Role: \`${input.dispatch.specialistRole}\``)
  }
  if (input.dispatch.workItemId) {
    lines.push(`- Work Item ID: \`${input.dispatch.workItemId}\``)
  }
  if (input.dispatch.targetScope) {
    lines.push(`- Assigned Disjoint Target Scope: \`${input.dispatch.targetScope}\``)
  }
  if (input.dispatch.previewProjectId) {
    lines.push(`- Target Preview Project ID: \`${input.dispatch.previewProjectId}\``)
  }
  if (input.dispatch.moduleId) {
    lines.push(
      `- Target Module Anchor: \`${input.dispatch.moduleId}\`${input.dispatch.sectionTitle ? ` (${input.dispatch.sectionTitle})` : ''}`,
    )
  }
  if (input.dispatch.annotationIds && input.dispatch.annotationIds.length > 0) {
    lines.push(`- Target Annotation IDs: ${input.dispatch.annotationIds.join(', ')}`)
  }
  lines.push(`- Requested At: ${input.dispatch.requestedAt}`)
  if (input.dispatch.source) {
    lines.push(`- Dispatch Source: \`${input.dispatch.source}\``)
  }
  if (input.dispatch.triggerEventSeqs && input.dispatch.triggerEventSeqs.length > 0) {
    lines.push(`- Trigger Event Seqs: ${input.dispatch.triggerEventSeqs.join(', ')}`)
  }
  lines.push(`- Brief: ${input.dispatch.summary}`)

  if (input.studioNotes.trim().length > 0) {
    lines.push('')
    lines.push('## Mid-Flight Customer Notes Relayed by Frontdesk')
    lines.push(input.studioNotes.trim())
  }

  if (!isResuming && input.container) {
    appendContainerContextLines(lines, input.container)
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  appendCollaborationModeSection(lines, effectiveCollaborationMode)

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions')
    lines.push(input.customInstructions.trim())
  }

  appendEntitlementNoticeSection(lines, input.entitlementNotice)

  const workerBillingMode = input.container?.pricingPolicy?.billingMode ?? 'outcome_hybrid'
  const workerHasPass = Boolean(
    input.project.usageSummary &&
      input.project.usageSummary.monthlyPassTokensTotal !== null &&
      input.project.usageSummary.monthlyPassTokensTotal >
        input.project.usageSummary.monthlyPassTokensUsed,
  )
  const workerIsMetered =
    workerBillingMode === 'payg' ||
    workerHasPass ||
    Boolean(input.container?.pricingPolicy?.usageQuota?.enabled)

  lines.push('')
  lines.push('## Background Studio Execution Discipline')
  lines.push(
    input.syncResult.cloudMode
      ? '- **Cloud-First MCP**: Read project/shared text files via `container_space_read` (use `container_space_fetch_local` ONLY for large binary files), write/patch drafts via `container_space_write` / `container_space_patch`, and publish deliverables via `container_publish_deliverables` (accepts cloud `fileId` directly).'
      : '- **Workspace & MCP**: Read/write files via Cloud Space MCP tools (`container_space_read`, `container_space_write`, `container_space_patch`) or local sandbox, and publish deliverables via `container_publish_deliverables`.',
  )
  if (input.dispatch.taskType === 'assemble') {
    lines.push(
      '- **Wave Assembler**: Merge specialist outputs cleanly, publish deliverables via `container_publish_deliverables`, and mark completed annotations via `container_resolve_annotations`.',
    )
  } else if (input.dispatch.wavePhase === 'qa') {
    const waveId = input.dispatch.waveId ? sanitizeSegment(input.dispatch.waveId) : 'wave'
    const verdictPath = path.join(input.sandboxDir, `${QA_VERDICT_FILE_PREFIX}${waveId}.json`)
    lines.push(
      `- **Independent Pre-Delivery QA (「换位拆台」)**: Load pinned \`working/00-facts/audience-persona.md\` + \`working/00-facts/style-contract.md\` + raw \`working/00-facts/\` evidence + the candidate draft via \`container_space_read\`, and run a 5-dimension Persona-Grounded Red-Blue audit strictly for **evidence-backed defects** ((1) Factual Rigor & Traceability to raw \`00-facts/\`; (2) Audience & Style-Contract Fit preserving dense tables/formal layouts when expected; (3) Anti-Sycophancy & Zero-AI-Slop; (4) Red-Line & Cross-Chapter Logic Attack; (5) Delivery Readiness with zero placeholders or internal jargon)—zero nitpick loops or style-preference churn. Report via \`container_post_team_event\` (\`kind: "agent_challenge"\`): if genuine \`BLOCKER\`/\`MAJOR\` evidence-backed defects exist, dispatch a crisp targeted rewrite or write \`${verdictPath}\` with \`{"outcome": "rejected", "targetRole": "...", "issueSummary": "...", "rewriteInstruction": "..."}\` (bounded to 1–2 crisp fix rounds max); otherwise emit \`verified\`. When review uncovers a repeatable non-PII domain blind spot, submit \`container_persona_upsert({ projectId: "${input.project.id}", mode: "propose", ... })\` with safe \`provenance\`.`,
    )
  } else if (input.dispatch.targetScope) {
    lines.push(
      `- **Disjoint Scope**: Write outputs ONLY under \`${input.dispatch.targetScope}\` so parallel specialists never collide.`,
    )
  }
  lines.push(
    `- **Mid-Flight Notes & 3 Boundaries**: Check \`${notesPath}\` if present; keep customer-facing outputs natural with zero internal paths/IDs/role slugs${workerIsMetered ? ' and no false free-trial claims' : ''}; exit cleanly without calling \`container_wait_reply\`.`,
  )

  return `${lines.join('\n')}\n`
}


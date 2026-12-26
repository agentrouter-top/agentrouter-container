// Pure state & workflow phase derivation for Warm Service Studio (Website 2).

export const state = {
  definition: null,
  me: null,
  credits: null,
  billing: null,
  billingModalTab: 'wallet', // 'wallet' | 'team' | 'pricing'
  billingHighlightPlanId: null,
  billingUnlockContext: null,
  selectedOrgId: null,
  orgUsage: null,
  projects: [],
  projectQuota: null, // { activeCount, archivedCount, maxActiveProjects, exempt }
  operatorProjects: [],
  projectDrawerTab: 'mine', // 'mine' | 'inbox'
  projectDrawerSearch: '',
  projectDrawerStatusFilter: 'all', // 'all' | 'active' | 'delivered' | 'completed'
  vaultProfiles: [],
  vaultItems: [],
  selectedVaultProfileId: '',
  // Separation of persistent Chief Agent chat thread vs right-hand Canvas preview project:
  // activeProjectId stays synced with chatProjectId for legacy chat/composer/SSE callers.
  chatProjectId: null,
  chatProject: null,
  previewProjectId: null,
  previewProject: null,
  previewFiles: [],
  previewFolders: [],
  previewExternalRefs: [],
  previewTrashCount: 0,
  previewArtifacts: [],
  previewArtifactCounts: null,
  previewArtifactConfig: null,
  artifactFreshDot: false,
  a3PopoverOpen: false,
  previewAnnotations: [],
  previewMasterDoc: null,
  previewShowArchived: false,
  previewUpdatedProjectIds: {}, // { [projectId]: timestampMs }
  previewLimitError: null, // { activeCount, archivedCount, maxActiveProjects, message } | null
  activeProjectId: null,
  activeProject: null,
  activeFiles: [],
  sharedSpaces: { studioFiles: [], customerFiles: [] },
  studioDrawerTab: 'project', // 'project' | 'shared'
  spaceActiveFolder: 'all', // 'all' | 'deliverables' | 'inputs' | 'working' | 'shared_customer' | 'shared_studio'
  spaceSidebarCollapsed: false,
  uploadingFiles: [], // [{ localId, name, bytes, status: 'uploading' | 'done' | 'error', area, errorMessage }]
  events: [],
  annotations: [],
  lastSeq: 0,
  hasOlderEvents: false,
  oldestLoadedSeq: null,
  closeSse: null,
  sseStatus: 'idle', // 'idle' | 'connecting' | 'connected' | 'reconnecting'
  sseCatchingUp: false,
  composerPendingFiles: [],
  stagedFilesByProject: {}, // { [projectId]: Array<{ id, filename, bytes, area }> }
  dismissedStagedAnnotationIdsByProject: {}, // { [projectId]: string[] }
  stagedPreviewOpen: false,
  failedMessages: [], // [{ localId, projectId, body, format, attachments, quote, idempotencyKey, errorMessage, retrying, isVoice }]
  activeQuote: null, // { fileId, filename, sectionTitle, selectedText, spaceScope, previewProjectId?, previewProjectTitle?, moduleId? }
  canvasOpen: false,
  activeCanvasFileId: null,
  canvasActivities: [],
  composerMode: 'text', // 'text' | 'voice'
  collaborationMode: 'teamwork', // 'teamwork' | 'swarm'
  awaitingFrontdesk: false,
  coordinatorReceiptState: null, // { stage, summary, specialistCount, waveId, replyToSeq, startedAt, updatedAt }
  liveOpsExpanded: false,
  studioStatus: null,
  usageSummary: null,
  welcomeCategory: 'all',
  launchingTemplateId: null,
  layer: 'storefront', // 'storefront' | 'workroom'
  viewMode: 'welcome', // 'welcome' | 'workroom' | 'quick-upload' | 'oidc-gate'
  toastTimer: null,

  // ---- XuZhang V5 Shared Foundation State (additive, zero breakage to existing keys) ----
  // Dual-space navigation state
  activeSpace: 'repo', // 'repo' | 'personal'
  personalSpaceFiles: [],
  personalSpaceGroups: [],
  personalSpaceLooseFiles: [],
  personalSpaceTotalBytes: 0,
  personalSpaceUploadErrors: [],
  railCollapsed: false,
  railSearchQuery: '',
  treeSelectedIds: new Set(),
  treeSelectionAnchorId: null,
  treeEditingNodeKey: null,

  // Left 60% canvas & preview state
  activeLeftTab: 'brief', // 'brief' | 'doc' | 'swarm' | 'file' | 'versions' | 'delivery'
  activeReadme: null,
  a4ZoomMode: 'fit', // 'fit' | 'manual' | '100'
  a4ZoomScale: 1.0,
  marginNotesVisible: true,
  activePreviewFile: null,
  activeVersionDiff: null,
  lastCanvasFocus: null,

  // Right 40% persistent single-conversation stream & dock state
  s2dProcessRowsById: {},
  s2dProcessRowOrder: [],
  s2dTurnTracesById: {},
  queuedMessages: [],
  inlineRatingState: 'hidden', // 'hidden' | 'ask' | 'followup' | 'thanks'
  inlineRatingScore: null, // 1 | 2 | 3 | 4 | 5 | null
  inlineRatingTrigger: null, // 'milestone_idle' | 'delivery_closeout' | 'manual' | null
  sseConnectionState: 'connected', // 'connected' | 'reconnecting' | 'offline'
  sseReconnectAttempt: 0,
  sseReconnectNextRetryAt: null,
  sseRecoveredAt: null,
  runtimeBuildHash: null,
  availableUpdateBuildHash: null,
  backgroundTasks: [], // Array<{ taskId, primitive: 'swarm'|'teamwork'|'agent'|'cron', name, model, actionVerb, state, startedAt, updatedAt, clickable, swarm? }>
  swarmBoardState: null,
  crossProjectNotifications: [],
}

export function formatYuan(credits, creditsPerYuan = 100) {
  const yuan = Number(credits || 0) / Number(creditsPerYuan || 100)
  return `¥${yuan.toFixed(2)}`
}

export function formatYuanShort(credits, creditsPerYuan = 100) {
  const yuan = Number(credits || 0) / Number(creditsPerYuan || 100)
  return Number.isInteger(yuan) ? `¥${yuan}` : `¥${yuan.toFixed(2)}`
}

export function formatCredits(credits, creditsPerYuan = 100) {
  const n = Number(credits || 0)
  return `${formatYuan(n, creditsPerYuan)}（${n.toLocaleString('zh-CN')} 积分）`
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  const gb = n / (1024 * 1024 * 1024)
  return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(2)} GB`
}

export function formatTime(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function formatFullTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN')
  } catch {
    return iso
  }
}

export function isUploadLocked(project) {
  if (!project) return false
  return project.workflowMode === 'consult' && !project.uploadUnlocked
}

export function isProjectArchived(project) {
  return Boolean(project && project.archivedAt)
}

export function getChatProjectId(s = state) {
  return s?.chatProjectId || s?.activeProjectId || null
}

export function getChatProject(s = state) {
  return s?.chatProject || s?.activeProject || null
}

export function getPreviewProjectId(s = state) {
  return s?.previewProjectId || s?.activeProjectId || null
}

export function getPreviewProject(s = state) {
  if (!s) return null
  if (s.previewProjectId && s.previewProject && s.previewProject.id === s.previewProjectId) {
    return s.previewProject
  }
  if (s.previewProject && !s.previewProjectId) return s.previewProject
  if (s.previewProjectId && s.activeProject && s.activeProject.id === s.previewProjectId) {
    return s.activeProject
  }
  return s.previewProject || s.activeProject || null
}

export function getPreviewFiles(s = state) {
  if (!s) return []
  const previewId = getPreviewProjectId(s)
  const chatId = getChatProjectId(s)
  if (previewId && chatId && previewId !== chatId) {
    return Array.isArray(s.previewFiles) ? s.previewFiles : []
  }
  if (Array.isArray(s.previewFiles) && s.previewFiles.length > 0) {
    return s.previewFiles
  }
  return Array.isArray(s.activeFiles) ? s.activeFiles : []
}

export function getPreviewAnnotations(s = state) {
  if (!s) return []
  const previewId = getPreviewProjectId(s)
  const chatId = getChatProjectId(s)
  if (previewId && chatId && previewId !== chatId) {
    return Array.isArray(s.previewAnnotations) ? s.previewAnnotations : []
  }
  if (Array.isArray(s.previewAnnotations) && s.previewAnnotations.length > 0) {
    return s.previewAnnotations
  }
  return Array.isArray(s.annotations) ? s.annotations : []
}

export function isPreviewDetachedFromChat(s = state) {
  const previewId = getPreviewProjectId(s)
  const chatId = getChatProjectId(s)
  return Boolean(previewId && chatId && previewId !== chatId)
}

export function syncChatAndPreviewProject({
  project = null,
  files = [],
  folders = undefined,
  externalRefs = undefined,
  trashCount = undefined,
  annotations = [],
  masterDoc = null,
} = {}) {
  const prevPid = state.previewProjectId
  const pid = project?.id || null
  const projectChanged = pid !== prevPid
  state.chatProjectId = pid
  state.chatProject = project
  state.activeProjectId = pid
  state.activeProject = project
  state.activeFiles = Array.isArray(files) ? files : []
  state.annotations = Array.isArray(annotations) ? annotations : []
  state.previewProjectId = pid
  state.previewProject = project
  state.previewFiles = Array.isArray(files) ? files : []
  if (folders !== undefined) {
    state.previewFolders = Array.isArray(folders) ? folders : []
  } else if (projectChanged || !pid) {
    state.previewFolders = []
  }
  if (externalRefs !== undefined) {
    state.previewExternalRefs = Array.isArray(externalRefs) ? externalRefs : []
  } else if (projectChanged || !pid) {
    state.previewExternalRefs = []
  }
  if (trashCount !== undefined) {
    state.previewTrashCount = Math.max(0, Number(trashCount) || 0)
  } else if (projectChanged || !pid) {
    state.previewTrashCount = 0
  }
  if (projectChanged || !pid) {
    state.activePreviewFile = null
    state.activeCanvasFileId = null
    state.previewArtifacts = []
    state.previewArtifactCounts = null
    state.previewArtifactConfig = null
    state.artifactFreshDot = false
    state.a3PopoverOpen = false
    if (state.treeSelectedIds instanceof Set) state.treeSelectedIds.clear()
    else state.treeSelectedIds = new Set()
    state.treeSelectionAnchorId = null
    state.treeEditingNodeKey = null
  }
  state.previewAnnotations = Array.isArray(annotations) ? annotations : []
  state.previewMasterDoc = masterDoc
  if (pid && state.previewUpdatedProjectIds?.[pid]) {
    delete state.previewUpdatedProjectIds[pid]
  }
}

export function markPreviewProjectUpdated(projectId, timestampMs = Date.now()) {
  if (!projectId) return
  if (!state.previewUpdatedProjectIds || typeof state.previewUpdatedProjectIds !== 'object') {
    state.previewUpdatedProjectIds = {}
  }
  if (getPreviewProjectId(state) === projectId) return
  state.previewUpdatedProjectIds[projectId] = timestampMs
}

export function clearPreviewProjectUpdated(projectId) {
  if (!projectId || !state.previewUpdatedProjectIds) return
  delete state.previewUpdatedProjectIds[projectId]
}

export function deriveProjectQuotaSummary(projects = state.projects, projectQuota = state.projectQuota) {
  const list = Array.isArray(projects) ? projects.filter((p) => p && !p.purgedAt) : []
  const derivedActive = list.filter((p) => !p.archivedAt).length
  const derivedArchived = list.filter((p) => Boolean(p.archivedAt)).length
  const activeCount = Number.isFinite(Number(projectQuota?.activeCount))
    ? Math.max(0, Number(projectQuota.activeCount))
    : derivedActive
  const archivedCount = Number.isFinite(Number(projectQuota?.archivedCount))
    ? Math.max(0, Number(projectQuota.archivedCount))
    : derivedArchived
  const maxActiveProjects = Number.isFinite(Number(projectQuota?.maxActiveProjects))
    ? Math.max(0, Number(projectQuota.maxActiveProjects))
    : 0
  const exempt = Boolean(projectQuota?.exempt)
  const isLimitReached = !exempt && maxActiveProjects > 0 && activeCount >= maxActiveProjects
  const remainingSlots =
    exempt || maxActiveProjects <= 0 ? null : Math.max(0, maxActiveProjects - activeCount)
  return {
    activeCount,
    archivedCount,
    maxActiveProjects,
    exempt,
    isLimitReached,
    remainingSlots,
  }
}

export function isProjectClosed(project) {
  if (!project) return false
  // Continuous engineering repo lifecycle: accepting a deliverable (`completed`) must NOT brick chat!
  // Only hard-cancelled or purged projects disable C3 chat; sending a message auto-reopens `completed`.
  return Boolean(project.purgedAt) || project.status === 'cancelled'
}

export function getUsageSummary(project) {
  if (!project) return state.usageSummary || null
  return project.usageSummary || (project === state.activeProject ? state.usageSummary : null) || null
}

export function formatCompactTokens(value) {
  const n = Number(value || 0)
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 10_000) {
    const wan = n / 10_000
    return `${Number.isInteger(wan) ? wan : wan.toFixed(wan >= 100 ? 0 : 1)}万`
  }
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return n.toLocaleString('zh-CN')
}

export function isPaygContainer(definition = state.definition) {
  return definition?.pricingPolicy?.billingMode === 'payg'
}

export function hasActiveMonthlyPass(billing = state.billing) {
  const sub = billing?.activeAccount?.activeSubscription
  return Boolean(sub && Number(sub.monthlyTokensRemaining || 0) > 0)
}

export function isProjectQuotaBlocked(project) {
  if (isManualReleaseProject(project)) return false
  const summary = getUsageSummary(project)
  if (!summary) return false
  return (
    summary.blocked === true ||
    summary.quotaStatus === 'blocked_insufficient_credits' ||
    summary.quotaStatus === 'blocked_member_limit' ||
    summary.quotaStatus === 'blocked_hard_cap'
  )
}

export function isFlatRevisionFeeWaived(project) {
  const summary = getUsageSummary(project)
  return Boolean(summary?.flatRevisionFeeWaived)
}

export function getStudioStatus(project) {
  return state.studioStatus || project?.studioStatus || { state: 'idle', taskType: null, summary: null }
}

export function deriveWorkflowPhase(project) {
  if (!project) return 'consult_unpaid'
  if (project.purgedAt) return 'purged'
  if (project.status === 'completed') return 'completed'
  const studio = getStudioStatus(project)
  if (studio?.state === 'running') return 'studio_running'
  if (project.workflowMode === 'consult' && !project.uploadUnlocked) {
    return 'consult_unpaid'
  }
  if (project.workflowMode === 'consult' && project.uploadUnlocked) {
    return 'consult_unlocked'
  }
  return 'direct_delivery'
}

export function deriveStageList(definition, project) {
  const baseStages = Array.isArray(definition?.stages) ? definition.stages : []
  const needsConsultStage =
    project?.workflowMode === 'consult' || project?.currentStageId === 'consult'
  if (!needsConsultStage) {
    return baseStages
  }
  const hasConsult = baseStages.some((s) => s.id === 'consult')
  if (hasConsult) return baseStages
  return [
    {
      id: 'consult',
      label: '需求沟通',
      description: '与专属顾问沟通需求、确认服务方案与报价',
    },
    ...baseStages,
  ]
}

export function isBlankProject(project) {
  return Boolean(project && project.intakeData?.entry === 'blank_project')
}

export function isManualReleaseProject(project) {
  return Boolean(project && project.deliveryReleaseMode === 'manual_release')
}

export function hasDeliverableFiles(files = state.activeFiles) {
  return Array.isArray(files) && files.some((f) => f && f.area === 'deliverables')
}

export function isStarterTemplateDeliverable(file, project = null) {
  if (!file) return false
  const ver = String(file.version || '').trim().toLowerCase()
  if (ver === 'v0.1' || ver === '0.1') return true
  if (project?.intakeData?.starterTemplateFileId && file.id === project.intakeData.starterTemplateFileId) {
    return true
  }
  const relPath = String(file.path || '').toLowerCase()
  const fname = String(file.filename || '').toLowerCase()
  if (relPath.startsWith('v0.1/') || /_范本(?:\.[^.]+)?$/.test(fname)) {
    return true
  }
  return false
}

export function hasPostStarterDeliverables(files = state.activeFiles, project = state.activeProject) {
  return (
    Array.isArray(files) &&
    files.some((f) => f && f.area === 'deliverables' && !isStarterTemplateDeliverable(f, project))
  )
}

export function deriveStageDisplayLabel(definition, project, files = state.activeFiles) {
  if (!project) return '需求沟通'
  if (project.purgedAt) return '已清理'
  const nonBilling = !isBillingEnabled(definition)
  if (project.status === 'completed') {
    if (project.intakeData?.signalCase?.status === 'recovered_upstream') return '已上游恢复'
    return nonBilling ? '已回执' : '已完成交付'
  }
  if (project.status === 'cancelled') return nonBilling ? '已驳回' : '已取消'
  if (nonBilling) {
    if (project.intakeData?.signalCase?.status === 'mitigated' || project.status === 'in_progress') {
      return '已批准'
    }
    if (project.status === 'open' || project.status === 'awaiting_customer') {
      return '待审批'
    }
  }
  if (project.status === 'delivered') return '成稿待验收'
  if (project.status === 'awaiting_customer') return '待确认'
  if (isManualReleaseProject(project)) {
    const targetFiles = project.id && project.id === state.activeProjectId ? files : []
    if (hasPostStarterDeliverables(targetFiles, project)) {
      return '成稿待验收'
    }
    return '已受理 · 团队打磨中'
  }

  const studio = getStudioStatus(project)
  const stages = deriveStageList(definition, project)
  const isIntakeStage = !project.currentStageId || project.currentStageId === 'intake'

  if (isIntakeStage) {
    if (studio?.state === 'running') {
      const activeStage = stages.find((s) => s.id !== 'intake' && s.id !== 'consult')
      return activeStage?.label || '协同制作中'
    }
    const targetFiles = project.id && project.id === state.activeProjectId ? files : []
    if (hasPostStarterDeliverables(targetFiles, project)) {
      return '成稿待验收'
    }
    if (
      hasDeliverableFiles(targetFiles) ||
      project.intakeData?.entry === 'template_first' ||
      project.intakeData?.starterTemplateFileId
    ) {
      return project.workflowMode === 'consult' ? '需求沟通' : '待完善'
    }
    if (isBlankProject(project) && Number(project.lastEventSeq || 0) === 0 && targetFiles.length === 0) {
      return '空白就绪'
    }
  }

  const matched = stages.find((s) => s.id === project.currentStageId)
  if (matched) return matched.label
  if (project.currentStageId === 'consult') return '需求沟通'
  return stages[0]?.label || '进行中'
}

export function deriveProjectStatusLabel(project) {
  if (!project) return ''
  if (project.purgedAt) return '已清理'
  if (project.archivedAt) return '已归档'
  const nonBilling = !isBillingEnabled(state.definition)
  if (project.status === 'completed') {
    if (project.intakeData?.signalCase?.status === 'recovered_upstream') return '已上游恢复'
    return nonBilling ? '已回执' : '已完成'
  }
  if (project.status === 'cancelled') return nonBilling ? '已驳回' : '已取消'
  if (nonBilling) {
    if (project.intakeData?.signalCase?.status === 'mitigated' || project.status === 'in_progress') {
      return '已批准'
    }
    if (project.status === 'open' || project.status === 'awaiting_customer') {
      return '待审批'
    }
  }
  if (isProjectQuotaBlocked(project)) {
    const qs = getUsageSummary(project)?.quotaStatus
    if (qs === 'blocked_member_limit') return '个人限额暂停'
    if (qs === 'blocked_insufficient_credits') return '余额不足暂停'
    return '额度已暂停'
  }
  const studio = getStudioStatus(project)
  if (studio?.state === 'running') return '制作中'
  if (project.workflowMode === 'consult' && !project.uploadUnlocked) return '咨询中'
  if (project.workflowMode === 'consult' && project.uploadUnlocked) return '待传材料'
  if (project.status === 'delivered') return '待验收'
  if (project.status === 'awaiting_customer') return '待确认'
  if (isManualReleaseProject(project)) return '已受理'
  if (isBlankProject(project) && Number(project.lastEventSeq || 0) === 0 && project.status === 'open') {
    return '空白就绪'
  }
  return '进行中'
}

export const NON_CHAT_EVENT_KINDS = new Set([
  'coordinator_receipt',
  'team_activity',
  'tool_activity',
  'cli_thought',
  'cli_action',
  'process_event',
  'canvas_focus',
  'background_tasks',
  'swarm_board_snapshot',
  'swarm_board_post',
  'agent_handoff',
  'agent_challenge',
  'canvas_activity',
  'file_updated',
  'subagent_tree',
])

export function isNonChatEventKind(kind) {
  return NON_CHAT_EVENT_KINDS.has(kind)
}

export function isSubstantiveAgentReply(evt) {
  if (!evt || evt.actor?.role !== 'agent') return false
  const kind = evt.payload?.kind
  return kind === 'text' || kind === 'card' || kind === 'annotation_resolution'
}

export function computeFrontdeskWaiting(events, pendingSending, project = null) {
  if (pendingSending) return true
  if (isManualReleaseProject(project)) return false
  if (isProjectClosed(project) || project?.status === 'completed') return false
  if (!events || events.length === 0) return false
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (!evt) continue
    if (isSubstantiveAgentReply(evt)) return false
    const kind = evt.payload?.kind
    if (
      isNonChatEventKind(kind) ||
      kind === 'milestone' ||
      kind === 'signal_received' ||
      kind === 'annotation' ||
      evt.actor?.role === 'system'
    ) {
      continue
    }
    if (evt.actor?.role === 'customer') {
      if (kind === 'card_response' && evt.payload?.action === 'accept') {
        return false
      }
      return true
    }
  }
  return false
}

export function collectSubmittedStagedAnnotationIds(events = state.events) {
  const submitted = new Set()
  if (!Array.isArray(events)) return submitted
  for (const evt of events) {
    if (evt?.actor?.role !== 'customer') continue
    const metaAnns = evt?.payload?.meta?.stagedAnnotationIds
    if (Array.isArray(metaAnns)) {
      for (const id of metaAnns) {
        if (typeof id === 'string' && id) submitted.add(id)
      }
    }
    if (evt?.payload?.kind === 'annotation_batch' && Array.isArray(evt.payload.annotationIds)) {
      for (const id of evt.payload.annotationIds) {
        if (typeof id === 'string' && id) submitted.add(id)
      }
    }
  }
  return submitted
}

export function getActiveStagedAnnotations(
  projectId = state.activeProjectId,
  annotations = state.annotations,
  events = state.events,
  dismissedByProject = state.dismissedStagedAnnotationIdsByProject,
) {
  if (!projectId || !Array.isArray(annotations) || annotations.length === 0) return []
  const submitted = collectSubmittedStagedAnnotationIds(events)
  const dismissed = new Set(Array.isArray(dismissedByProject?.[projectId]) ? dismissedByProject[projectId] : [])
  return annotations.filter(
    (ann) =>
      ann &&
      ann.id &&
      ann.status === 'open' &&
      ann.intent !== 'approve' &&
      !submitted.has(ann.id) &&
      !dismissed.has(ann.id),
  )
}

export function getActiveStagedFiles(
  projectId = state.activeProjectId,
  stagedByProject = state.stagedFilesByProject,
  activeFiles = state.activeFiles,
) {
  if (!projectId) return []
  const rawList = Array.isArray(stagedByProject?.[projectId]) ? stagedByProject[projectId] : []
  if (rawList.length === 0) return []
  const existingIds = new Set(
    (Array.isArray(activeFiles) ? activeFiles : []).map((f) => f?.id).filter(Boolean),
  )
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    if (!item?.id || seen.has(item.id)) continue
    if (existingIds.size > 0 && !existingIds.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

export function deriveConsultTitleFromText(text) {
  const cleaned = String(text || '').replace(/\[语音消息[^\]]*\]/g, '').trim()
  if (!cleaned) return '语音咨询委托'
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned
}

export function countPriorRevisionRequests(events = state.events) {
  let count = 0
  for (const evt of events) {
    if (
      evt.payload?.kind === 'card_response' &&
      evt.payload.cardType === 'deliverable_bundle' &&
      evt.payload.action === 'request_changes'
    ) {
      count += 1
    }
  }
  return count
}

export function getOutcomeFees(definition = state.definition) {
  return definition?.pricingPolicy?.outcomeFees || null
}

export function isBillingEnabled(definition = state.definition) {
  return definition?.primitives?.some((p) => p.id === 'billing_credits' && p.enabled) !== false
}

export function isZeroCostContainer(definition = state.definition) {
  if (!isBillingEnabled(definition)) return true
  const pp = definition?.pricingPolicy
  if (!pp) return false
  if (pp.holdOnApprovalGate) return false
  const fees = pp.outcomeFees
  if (fees) {
    if (
      Number(fees.initialDraftCredits || 0) > 0 ||
      Number(fees.revisionRequestCredits || 0) > 0 ||
      Number(fees.analysisCredits || 0) > 0 ||
      Number(fees.finalAcceptanceCredits || 0) > 0
    ) {
      return false
    }
  }
  const tiers = Array.isArray(pp.tiers) ? pp.tiers : []
  if (tiers.some((t) => Number(t?.credits || 0) > 0)) {
    return false
  }
  return Boolean(fees || tiers.length > 0)
}

export function computeNextRevisionInfo(
  card,
  definition = state.definition,
  events = state.events,
  project = state.activeProject,
) {
  const fees = getOutcomeFees(definition)
  const cpy = fees?.creditsPerYuan || definition?.pricingPolicy?.creditsPerYuan || 100
  const flatRevisionFeeWaived = isFlatRevisionFeeWaived(project)

  if (flatRevisionFeeWaived) {
    return {
      remainingFree: 0,
      nextFeeCredits: 0,
      creditsPerYuan: cpy,
      flatRevisionFeeWaived: true,
    }
  }

  let remainingFree = 0
  if (typeof card?.includedRevisionsRemaining === 'number') {
    remainingFree = Math.max(0, card.includedRevisionsRemaining)
  } else if (fees) {
    const prior = countPriorRevisionRequests(events)
    remainingFree = Math.max(0, (fees.includedFreeRevisions || 0) - prior)
  }

  let nextFeeCredits = 0
  if (typeof card?.nextRevisionFeeCredits === 'number') {
    nextFeeCredits = Math.max(0, card.nextRevisionFeeCredits)
  } else if (fees) {
    nextFeeCredits = remainingFree > 0 ? 0 : Math.max(0, fees.revisionRequestCredits || 0)
  }

  return { remainingFree, nextFeeCredits, creditsPerYuan: cpy, flatRevisionFeeWaived: false }
}

// ============================================================================
// XuZhang V5 Shared State Helpers, localStorage Queue Persistence & Hydration
// ============================================================================

export const V5_QUEUED_MESSAGES_STORAGE_KEY = 'xuzhang_v5_queued_messages_v1'
export const V5_VALID_SPACES = new Set(['repo', 'personal'])
export const V5_VALID_LEFT_TABS = new Set(['brief', 'doc', 'swarm', 'file', 'versions', 'delivery'])
export const V5_VALID_RATING_STATES = new Set(['hidden', 'ask', 'followup', 'thanks'])
export const V5_VALID_SSE_STATES = new Set(['connected', 'reconnecting', 'offline'])
export const V5_VALID_PRIMITIVES = new Set(['swarm', 'teamwork', 'agent', 'cron'])
export const V5_VALID_PROCESS_KINDS = new Set([
  'thought',
  'read',
  'command',
  'search',
  'write',
  'tool',
  'spawn',
  'message_subagent',
  'wait_subagent',
  'canvas_focus',
  'feedback',
  'cron',
])
export const V5_VALID_PROCESS_STATUSES = new Set(['running', 'done', 'waiting', 'failed'])

export const A4_WIDTH_PX = 794
export const A4_HEIGHT_PX = 1123
export const A4_MIN_SCALE = 0.45
export const A4_MAX_SCALE = 1.25
export const A4_ZOOM_STEP = 0.1
export const A4_MARGIN_COL_WIDTH = 146
export const A4_ROW_GAP = 14
export const A4_DESK_PAD_X = 28

export function computeA4FitScale(viewportWidthPx, hasMarginNotes = true) {
  const vw = Math.max(0, Number(viewportWidthPx) || 0)
  const reserved = hasMarginNotes
    ? A4_MARGIN_COL_WIDTH + A4_ROW_GAP + A4_DESK_PAD_X
    : A4_DESK_PAD_X
  const availForPaper = Math.max(360, vw - reserved)
  const raw = Math.floor((availForPaper / A4_WIDTH_PX) * 100) / 100
  return Math.min(1.0, Math.max(A4_MIN_SCALE, raw))
}

function resolveBrowserStorage(storageOverride) {
  if (storageOverride !== undefined) return storageOverride
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : null
  } catch {
    return null
  }
}

function sanitizeQueuedMessageEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const body = String(raw.body ?? '').trim()
  if (!body) return null
  const id =
    String(raw.id || '').trim() ||
    `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const projectId = raw.projectId ? String(raw.projectId).trim() : null
  const createdAt =
    typeof raw.createdAt === 'string' && raw.createdAt
      ? raw.createdAt
      : new Date().toISOString()
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments
        .filter((a) => a && typeof a === 'object')
        .map((a) => ({
          ...(a.id ? { id: String(a.id) } : {}),
          ...(a.filename ? { filename: String(a.filename) } : {}),
          ...(a.bytes !== undefined ? { bytes: Math.max(0, Number(a.bytes) || 0) } : {}),
        }))
    : []
  const quote =
    raw.quote && typeof raw.quote === 'object'
      ? {
          ...(raw.quote.fileId ? { fileId: String(raw.quote.fileId) } : {}),
          ...(raw.quote.filename ? { filename: String(raw.quote.filename) } : {}),
          ...(raw.quote.sectionTitle ? { sectionTitle: String(raw.quote.sectionTitle) } : {}),
          ...(raw.quote.selectedText ? { selectedText: String(raw.quote.selectedText) } : {}),
          ...(raw.quote.spaceScope ? { spaceScope: String(raw.quote.spaceScope) } : {}),
        }
      : null
  return {
    id,
    projectId,
    body,
    attachments,
    quote,
    createdAt,
  }
}

export function loadQueuedMessages(projectId = null, storageOverride = undefined) {
  const storage = resolveBrowserStorage(storageOverride)
  if (!storage || typeof storage.getItem !== 'function') return []
  try {
    const raw = storage.getItem(V5_QUEUED_MESSAGES_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const items = parsed.map(sanitizeQueuedMessageEntry).filter(Boolean).slice(0, 50)
    if (projectId) {
      return items.filter((item) => !item.projectId || item.projectId === projectId)
    }
    return items
  } catch {
    return []
  }
}

export function persistQueuedMessages(messages = state.queuedMessages, storageOverride = undefined) {
  const storage = resolveBrowserStorage(storageOverride)
  const clean = (Array.isArray(messages) ? messages : [])
    .map(sanitizeQueuedMessageEntry)
    .filter(Boolean)
    .slice(0, 50)
  if (!storage || typeof storage.setItem !== 'function') return clean
  try {
    if (clean.length === 0 && typeof storage.removeItem === 'function') {
      storage.removeItem(V5_QUEUED_MESSAGES_STORAGE_KEY)
    } else {
      storage.setItem(V5_QUEUED_MESSAGES_STORAGE_KEY, JSON.stringify(clean))
    }
  } catch {
    // Ignore private-mode / quota errors gracefully
  }
  return clean
}

export function hydrateQueuedMessages(storageOverride = undefined, s = state) {
  const loaded = loadQueuedMessages(null, storageOverride)
  s.queuedMessages = loaded
  return loaded
}

export function getQueuedMessagesForProject(
  projectId = getChatProjectId(state),
  list = state.queuedMessages,
) {
  const items = Array.isArray(list) ? list : []
  if (!projectId) return items
  return items.filter((item) => !item?.projectId || item.projectId === projectId)
}

export function enqueueQueuedMessage(entry, storageOverride = undefined, s = state) {
  const normalized = sanitizeQueuedMessageEntry({
    projectId: getChatProjectId(s),
    ...entry,
  })
  if (!normalized) return null
  const current = Array.isArray(s.queuedMessages) ? s.queuedMessages : []
  const next = [...current.filter((item) => item.id !== normalized.id), normalized].slice(-50)
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return normalized
}

export function updateQueuedMessage(id, patch = {}, storageOverride = undefined, s = state) {
  if (!id || !Array.isArray(s.queuedMessages)) return null
  let updated = null
  const next = []
  for (const item of s.queuedMessages) {
    if (item && item.id === id) {
      const candidate = sanitizeQueuedMessageEntry({ ...item, ...patch, id: item.id })
      if (candidate) {
        updated = candidate
        next.push(candidate)
      }
    } else if (item) {
      next.push(item)
    }
  }
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return updated
}

export function removeQueuedMessage(id, storageOverride = undefined, s = state) {
  if (!id || !Array.isArray(s.queuedMessages)) return null
  let removed = null
  const next = []
  for (const item of s.queuedMessages) {
    if (item && item.id === id) {
      removed = item
    } else if (item) {
      next.push(item)
    }
  }
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return removed
}

export function clearQueuedMessages(projectId = null, storageOverride = undefined, s = state) {
  const current = Array.isArray(s.queuedMessages) ? s.queuedMessages : []
  const next = projectId
    ? current.filter((item) => item && item.projectId && item.projectId !== projectId)
    : []
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return s.queuedMessages
}

export function setActiveSpace(space, s = state) {
  if (!V5_VALID_SPACES.has(space)) return s.activeSpace
  s.activeSpace = space
  return s.activeSpace
}

export function setActiveLeftTab(tab, s = state) {
  if (!V5_VALID_LEFT_TABS.has(tab)) return s.activeLeftTab
  s.activeLeftTab = tab
  return s.activeLeftTab
}

export function setInlineRatingState(nextState, { score, trigger } = {}, s = state) {
  if (!V5_VALID_RATING_STATES.has(nextState)) return s.inlineRatingState
  s.inlineRatingState = nextState
  if (score !== undefined) {
    const n = Number(score)
    s.inlineRatingScore = Number.isInteger(n) && n >= 1 && n <= 5 ? n : null
  } else if (nextState === 'hidden' || nextState === 'ask') {
    s.inlineRatingScore = null
  }
  if (trigger !== undefined) {
    s.inlineRatingTrigger = trigger || null
  } else if (nextState === 'hidden') {
    s.inlineRatingTrigger = null
  }
  return s.inlineRatingState
}

export function pushCrossProjectNotification(notif, s = state) {
  if (!notif || typeof notif !== 'object' || !notif.projectId) return null
  if (!Array.isArray(s.crossProjectNotifications)) {
    s.crossProjectNotifications = []
  }
  const item = {
    id:
      String(notif.id || '').trim() ||
      `cpn_${notif.projectId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    projectId: String(notif.projectId),
    projectTitle: String(notif.projectTitle || '后台工程'),
    summary: String(notif.summary || '后台任务已完成'),
    targetView: notif.targetView ? String(notif.targetView) : 'brief',
    targetFileId: notif.targetFileId ? String(notif.targetFileId) : null,
    kind: notif.kind ? String(notif.kind) : 'completed',
    createdAt:
      typeof notif.createdAt === 'string' && notif.createdAt
        ? notif.createdAt
        : new Date().toISOString(),
    read: Boolean(notif.read),
  }
  const filtered = s.crossProjectNotifications.filter((n) => n && n.id !== item.id)
  s.crossProjectNotifications = [item, ...filtered].slice(0, 40)
  return item
}

export function markCrossProjectNotificationRead(id, s = state) {
  if (!id || !Array.isArray(s.crossProjectNotifications)) return
  for (const item of s.crossProjectNotifications) {
    if (item && item.id === id) item.read = true
  }
}

export function markAllCrossProjectNotificationsRead(s = state) {
  if (!Array.isArray(s.crossProjectNotifications)) return
  for (const item of s.crossProjectNotifications) {
    if (item) item.read = true
  }
}

// ---- Normalized V5 Telemetry Hydration (`team_activity` & `StudioStatusSummary.specialists`) ----

// Unicode-escaped internal jargon scrub so V5 normalized state never carries restricted customer terms.
const V5_RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g

function sanitizeV5InlineText(raw, maxLen = 220) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim()) return ''
  text = text.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, ' ')
  text = text.replace(/<thought\b[^>]*>[\s\S]*?(?:<\/thought>|$)/gi, ' ')
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, '')
  text = text.replace(/\b(?:ar_brg|art|nap|whsec|ghp|gho|github_pat)_[A-Za-z0-9._-]+\b/g, '')
  text = text.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '')
  text = text.replace(/file:\/\/\/[^\s)\]>，。；！？"']+/gi, '')
  text = text.replace(/[A-Za-z]:[/\\][^\s)\]>，。；！？"']+/g, '')
  text = text.replace(
    /(?:^|(?<=[\s(（"'“《]))\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^\s)\]>，。；！？"']+/gi,
    '',
  )
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(V5_RESTRICTED_JARGON_RE, '')
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (maxLen > 0 && text.length > maxLen) {
    text = `${text.slice(0, Math.max(4, maxLen - 1)).trimEnd()}…`
  }
  return text
}

function tryParseJsonObject(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function parseOptionalDurationMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  const cleaned = typeof raw === 'string' ? raw.replace(/^ms:/i, '').trim() : raw
  if (cleaned === '') return null
  const n = Number(cleaned)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

function sanitizeV5ThoughtExcerpt(raw, maxLen = 140) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim()) return ''
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-•*]|\d+\.)\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
  return sanitizeV5InlineText(text, maxLen)
}

function normalizeV5ProcessKind(rawKind, fallbackTaskType = '') {
  const k = String(rawKind || '').trim().toLowerCase()
  if (V5_VALID_PROCESS_KINDS.has(k)) return k
  if (k === 'cli_thought') return 'thought'
  if (k === 'write' || k === 'edit') return 'write'
  if (k === 'analyze' || k === 'tool') return 'tool'
  if (k === 'team') return 'spawn'
  const fb = String(fallbackTaskType || '').trim().toLowerCase()
  if (fb === 'cli_thought') return 'thought'
  if (fb === 'canvas_focus') return 'canvas_focus'
  if (fb === 'feedback') return 'feedback'
  return 'read'
}

function normalizeV5TurnTraceStats(raw) {
  if (!raw || typeof raw !== 'object') return null
  const read = Math.max(0, Math.floor(Number(raw.read) || 0))
  const command = Math.max(0, Math.floor(Number(raw.command) || 0))
  const search = Math.max(0, Math.floor(Number(raw.search) || 0))
  const write = Math.max(0, Math.floor(Number(raw.write) || 0))
  const collab = Math.max(0, Math.floor(Number(raw.collab) || 0))
  const other = Math.max(0, Math.floor(Number(raw.other) || 0))
  const sum = read + command + search + write + collab + other
  const total = Math.max(sum, Math.floor(Number(raw.total) || 0))
  return { total, read, command, search, write, collab, other }
}

function normalizeV5ProcessStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase()
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'failed' || s === 'error' || s === 'rejected') return 'failed'
  if (s === 'waiting' || s === 'reviewing' || s === 'queued' || s === 'warn') return 'waiting'
  return 'running'
}

function defaultV5ProcessVerb(kind, status) {
  const table = {
    thought: { running: '正在思考', done: '思考了', waiting: '思考受阻', failed: '思考已中断' },
    read: { running: '正在查阅文件', done: '查阅了文件', waiting: '等待文件就绪', failed: '查阅文件异常' },
    command: { running: '正在执行命令', done: '执行了命令', waiting: '等待命令完成', failed: '命令执行异常' },
    search: { running: '正在检索资料', done: '检索了资料', waiting: '等待检索就绪', failed: '检索资料异常' },
    write: { running: '正在修订文稿', done: '修订了文稿', waiting: '等待文稿落盘', failed: '修订文稿失败' },
    tool: { running: '正在执行操作', done: '执行了操作', waiting: '等待操作完成', failed: '执行操作异常' },
    spawn: { running: '正在派出专才', done: '派出了专才', waiting: '专才排队中', failed: '专才启动失败' },
    message_subagent: { running: '正在联络专才', done: '已联络专才', waiting: '等待专才读取', failed: '联络专才超时' },
    wait_subagent: { running: '正在等待回执', done: '已收到回执', waiting: '等待确认', failed: '回执异常' },
    canvas_focus: { running: '正在定位左侧预览', done: '已在左侧打开', waiting: '目标文档同步中', failed: '左侧定位失败' },
    feedback: { running: '正在提交改进反馈', done: '已提交改进反馈', waiting: '等待反馈确认', failed: '反馈提交失败' },
    cron: { running: '正在执行定时巡检', done: '定时巡检通过', waiting: '巡检检出待处理项', failed: '本次巡检已跳过' },
  }
  return table[kind]?.[status] || (status === 'done' ? '已完成' : '正在处理')
}

function upsertS2dProcessRow(row, s = state) {
  if (!row || !row.eventId) return null
  if (!s.s2dProcessRowsById || typeof s.s2dProcessRowsById !== 'object') {
    s.s2dProcessRowsById = {}
  }
  if (!Array.isArray(s.s2dProcessRowOrder)) {
    s.s2dProcessRowOrder = []
  }
  const existing = s.s2dProcessRowsById[row.eventId]
  const lane =
    row.lane ||
    existing?.lane ||
    (/^(?:trace_wk_|wk_)/i.test(String(row.eventId || '')) ? 'worker' : 'frontdesk')
  const merged = {
    eventId: row.eventId,
    turnKey: row.turnKey || existing?.turnKey || '',
    lane,
    kind: row.kind || existing?.kind || 'read',
    status: row.status || existing?.status || 'running',
    verb: row.verb || existing?.verb || defaultV5ProcessVerb(row.kind || 'read', row.status || 'running'),
    target: row.target !== undefined ? row.target : existing?.target || '',
    summary: row.summary || existing?.summary || '',
    fullText: row.fullText || existing?.fullText || row.summary || '',
    durationMs: row.durationMs !== null && row.durationMs !== undefined ? row.durationMs : existing?.durationMs ?? null,
    targetFileId: row.targetFileId || existing?.targetFileId || null,
    startedAt: existing?.startedAt || row.startedAt || row.updatedAt || '',
    updatedAt: row.updatedAt || existing?.updatedAt || '',
    seq: Number.isFinite(Number(row.seq)) ? Number(row.seq) : existing?.seq ?? 0,
  }
  s.s2dProcessRowsById[row.eventId] = merged
  if (!existing && !s.s2dProcessRowOrder.includes(row.eventId)) {
    s.s2dProcessRowOrder.push(row.eventId)
  }
  return merged
}

const SHORT_ACTION_VERB_MAX_CHARS = 18

function normalizeBackgroundTaskPrimitive(rawPrimitive) {
  const p = String(rawPrimitive || '').trim().toLowerCase()
  if (V5_VALID_PRIMITIVES.has(p)) return p
  if (p.includes('swarm')) return 'swarm'
  if (p.includes('cron') || p.includes('schedule')) return 'cron'
  if (p.includes('team')) return 'teamwork'
  return 'agent'
}

function normalizeBackgroundTaskState(rawState) {
  const st = String(rawState || '').trim().toLowerCase()
  if (st === 'done' || st === 'completed' || st === 'verified') return 'done'
  if (st === 'waiting' || st === 'queued' || st === 'reviewing' || st === 'idle') return 'waiting'
  return 'running'
}

function defaultActionVerbForTaskState(taskState, taskType = '', primitive = 'agent') {
  if (taskState === 'done') return primitive === 'swarm' ? '已收口' : '已完成'
  if (taskState === 'waiting') return '等待回执中…'
  if (primitive === 'swarm') return '讨论推进中'
  if (primitive === 'cron') return '运行中'
  const tt = String(taskType || '').trim().toLowerCase()
  if (/analy|research|triage|intake/.test(tt)) return '分析核验中…'
  if (/draft|write|doc|compose/.test(tt)) return '撰写修订中…'
  if (/review|qa|audit|compliance|check|verify/.test(tt)) return '合规复核中…'
  return '处理推进中…'
}

function sanitizeShortActionVerb(rawVerb, { state: taskState = 'running', taskType = '', primitive = 'agent' } = {}) {
  const fallback = defaultActionVerbForTaskState(taskState, taskType, primitive)
  const cleaned = sanitizeV5InlineText(rawVerb, 0)
  if (!cleaned) return fallback
  const chars = Array.from(cleaned)
  if (chars.length > SHORT_ACTION_VERB_MAX_CHARS || /[。！？；，,（）()《》:：]/.test(cleaned)) {
    return fallback
  }
  return cleaned
}

function isDispatchStubTaskId(taskId) {
  return /^tc_frontdesk_/i.test(String(taskId || '').trim())
}

function backgroundTaskDedupeKey(primitive, name) {
  const cleanName = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!cleanName) return ''
  return `${primitive}::${cleanName}`
}

function isGenericFallbackActionVerb(verb) {
  const s = String(verb || '').trim()
  return (
    !s ||
    s === '处理推进中…' ||
    s === '分析核验中…' ||
    s === '撰写修订中…' ||
    s === '合规复核中…' ||
    s === '协同核验中…' ||
    s === '运行中'
  )
}

function deriveWorkerVerbFromTraceRows(rows, taskState) {
  if (taskState === 'done') return '已完成'
  if (taskState === 'waiting') return '等待回执中…'
  const list = Array.isArray(rows) ? rows : []
  let activeRow = null
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i] && list[i].status === 'running') {
      activeRow = list[i]
      break
    }
  }
  if (!activeRow) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] && !list[i].elided && list[i].kind !== 'elided') {
        activeRow = list[i]
        break
      }
    }
  }
  if (!activeRow) return '处理推进中…'
  switch (activeRow.kind) {
    case 'read':
      return '查阅文件中…'
    case 'command':
      return '执行命令中…'
    case 'search':
      return '检索资料中…'
    case 'write':
      return '撰写修订中…'
    case 'thought':
      return '思考推演中…'
    case 'spawn':
    case 'message_subagent':
      return '协同推进中…'
    case 'wait_subagent':
      return '等待回执中…'
    default:
      return '处理推进中…'
  }
}

// Strict ISO-8601 prefix guard so V8's loose Date.parse("wave-2" | "dispatch-1" | "task-1")
// can NEVER misparse hyphenated semantic IDs as year-2001 dates!
const STRICT_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/

function parseIsoTimestampMs(raw) {
  if (typeof raw !== 'string') return NaN
  const trimmed = raw.trim()
  if (!trimmed || !STRICT_ISO_TIMESTAMP_RE.test(trimmed)) return NaN
  return Date.parse(trimmed)
}

function pickNewerIso(a, b) {
  const ma = parseIsoTimestampMs(a)
  const mb = parseIsoTimestampMs(b)
  if (Number.isFinite(mb) && (!Number.isFinite(ma) || mb > ma)) return b
  if (Number.isFinite(ma)) return a
  return b || a || ''
}

function pickEarlierIso(a, b) {
  const ma = parseIsoTimestampMs(a)
  const mb = parseIsoTimestampMs(b)
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma <= mb ? a : b
  if (Number.isFinite(ma)) return a
  if (Number.isFinite(mb)) return b
  return a || b || ''
}

function normalizeWaveDispatchKey(rawId) {
  const trimmed = String(rawId || '').trim()
  if (!trimmed) return ''
  return trimmed.replace(/^trace_wk_/i, '').replace(/_\d{10,16}$/, '')
}

function areSameWaveDispatch(prevDispatchId, incomingDispatchId) {
  const a = String(prevDispatchId || '').trim()
  const b = String(incomingDispatchId || '').trim()
  if (!a || !b) return null
  if (a === b) return true
  const normA = normalizeWaveDispatchKey(a)
  const normB = normalizeWaveDispatchKey(b)
  if (normA && normB && normA === normB) return true
  return false
}

const SAME_WAVE_STUB_MAX_SKEW_MS = 120_000

function normalizeSwarmPost(raw, fallbackSeq = 0, fallbackIso = '') {
  if (!raw || typeof raw !== 'object') return null
  const seq = Number.isFinite(Number(raw.seq)) ? Number(raw.seq) : fallbackSeq
  const who = sanitizeV5InlineText(raw.who || raw.fromAgent || raw.agent || raw.agentLabel || 'member', 48)
  const detail = sanitizeV5InlineText(raw.detail || raw.summary || raw.body || raw.text || '', 600)
  const preview = sanitizeV5InlineText(raw.preview || detail, 140)
  if (!preview && !detail) return null
  const fullTime = String(raw.fullTime || raw.timestamp || fallbackIso || '')
  let time = String(raw.time || '')
  if (!time && fullTime && Number.isFinite(Date.parse(fullTime))) {
    const d = new Date(fullTime)
    time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const rawTag = String(raw.tag || '').trim().toLowerCase()
  const tag = ['done', 'pass', 'stall', 'handoff', 'challenge', 'fix'].includes(rawTag) ? rawTag : ''
  return {
    seq,
    time,
    fullTime,
    who,
    ago: String(raw.ago || ''),
    tag,
    preview,
    detail: detail || preview,
    ...(raw.docJump && typeof raw.docJump === 'object' ? { docJump: raw.docJump } : {}),
  }
}

export function mergeSwarmBoardSnapshot(snapshot, s = state) {
  if (!snapshot || typeof snapshot !== 'object') return s.swarmBoardState
  const prev = s.swarmBoardState && typeof s.swarmBoardState === 'object' ? s.swarmBoardState : null
  const incomingPosts = Array.isArray(snapshot.posts)
    ? snapshot.posts.map((p, idx) => normalizeSwarmPost(p, idx + 1, snapshot.updatedAt)).filter(Boolean)
    : null
  const prevPosts = Array.isArray(prev?.posts) ? prev.posts : []
  let posts
  if (
    incomingPosts &&
    incomingPosts.length === 1 &&
    prevPosts.length > 0 &&
    incomingPosts[0].seq > prevPosts[prevPosts.length - 1].seq
  ) {
    posts = [...prevPosts, incomingPosts[0]].slice(-200)
  } else {
    const mergedPostsMap = new Map()
    for (const p of prevPosts) {
      if (p) mergedPostsMap.set(p.seq, p)
    }
    if (incomingPosts) {
      for (const p of incomingPosts) {
        mergedPostsMap.set(p.seq, p)
      }
    }
    posts = Array.from(mergedPostsMap.values())
      .sort((a, b) => a.seq - b.seq)
      .slice(-200)
  }

  const rawRoster = Array.isArray(snapshot.roster)
    ? snapshot.roster
    : Array.isArray(snapshot.rosterSnapshot)
      ? snapshot.rosterSnapshot
      : null
  const roster = rawRoster
    ? rawRoster
        .filter((m) => m && typeof m === 'object' && (m.name || m.role))
        .map((m) => ({
          name: sanitizeV5InlineText(m.name || m.role, 48),
          model: sanitizeV5InlineText(m.model || '', 48),
          status: ['working', 'waiting', 'done', 'stopped', 'error'].includes(
            String(m.status || m.state || '').toLowerCase(),
          )
            ? String(m.status || m.state).toLowerCase()
            : 'waiting',
          lastPostAgo: sanitizeV5InlineText(m.lastPostAgo || '', 24),
        }))
    : prev?.roster || []

  const rawOverview = snapshot.overview && typeof snapshot.overview === 'object' ? snapshot.overview : null
  const overview = rawOverview
    ? {
        percent: Number.isFinite(Number(rawOverview.percent))
          ? Math.max(0, Math.min(100, Math.round(Number(rawOverview.percent))))
          : prev?.overview?.percent ?? 0,
        doneMilestones: Number.isFinite(Number(rawOverview.doneMilestones))
          ? Math.max(0, Number(rawOverview.doneMilestones))
          : prev?.overview?.doneMilestones ?? 0,
        totalMilestones: Number.isFinite(Number(rawOverview.totalMilestones))
          ? Math.max(0, Number(rawOverview.totalMilestones))
          : prev?.overview?.totalMilestones ?? 0,
        streams: Array.isArray(rawOverview.streams)
          ? rawOverview.streams.map((st) => ({
              name: sanitizeV5InlineText(st?.name || st?.title || '', 48),
              done: Math.max(0, Number(st?.done ?? st?.completedTasks ?? 0) || 0),
              total: Math.max(0, Number(st?.total ?? st?.totalTasks ?? 0) || 0),
            }))
          : prev?.overview?.streams || [],
      }
    : prev?.overview || { percent: 0, doneMilestones: 0, totalMilestones: 0, streams: [] }

  const postCount = Math.max(
    Number(snapshot.postCount || 0) || 0,
    posts.length,
    prev?.postCount || 0,
  )

  s.swarmBoardState = {
    swarmId: String(snapshot.swarmId || prev?.swarmId || 'swarm_active'),
    title: sanitizeV5InlineText(snapshot.title || snapshot.goalTitle || prev?.title || '', 96),
    postCount,
    overview,
    roster,
    completedFolded: Array.isArray(snapshot.completedFolded)
      ? snapshot.completedFolded.map((n) => sanitizeV5InlineText(n, 48)).filter(Boolean)
      : prev?.completedFolded || [],
    posts,
    updatedAt: String(snapshot.updatedAt || prev?.updatedAt || new Date().toISOString()),
  }
  return s.swarmBoardState
}

export function upsertBackgroundTasks(rawTasks, { replace = false } = {}, s = state) {
  if (!Array.isArray(rawTasks)) return s.backgroundTasks
  const existingList = Array.isArray(s.backgroundTasks) ? s.backgroundTasks : []
  const orderedIds = replace ? [] : existingList.map((t) => t?.taskId).filter(Boolean)
  const nextById = replace
    ? new Map()
    : new Map(existingList.filter((t) => t && t.taskId).map((t) => [t.taskId, t]))

  const findDedupeMatch = (primitive, name, excludeId) => {
    const key = backgroundTaskDedupeKey(primitive, name)
    if (!key) return null
    for (const [id, item] of nextById.entries()) {
      if (id === excludeId || !item) continue
      if (backgroundTaskDedupeKey(item.primitive, item.name) === key) {
        return item
      }
    }
    return null
  }

  for (let idx = 0; idx < rawTasks.length; idx += 1) {
    const raw = rawTasks[idx]
    if (!raw || typeof raw !== 'object') continue
    const incomingId = String(raw.taskId || raw.role || raw.id || `task_${idx}`).trim()
    if (!incomingId) continue

    const primitive = normalizeBackgroundTaskPrimitive(raw.primitive)
    const taskState = normalizeBackgroundTaskState(raw.state)
    const exactPrev = nextById.get(incomingId) || null
    const name = sanitizeV5InlineText(raw.name || raw.label || exactPrev?.name || incomingId, 80)
    const dedupeMatch = exactPrev ? null : findDedupeMatch(primitive, name, incomingId)

    const incomingIsStub = isDispatchStubTaskId(incomingId)
    const matchIsStub = dedupeMatch ? isDispatchStubTaskId(dedupeMatch.taskId) : false

    // Case A: Stale `tc_frontdesk_*` dispatch stub collides with an existing real specialist/worker entry.
    // Never create a duplicate row, NEVER downgrade an active worker to `done`, and NEVER pull
    // an evening wave's `startedAt` back to a stale morning stub!
    if (dedupeMatch && incomingIsStub && !matchIsStub) {
      const incomingModel =
        raw.model && raw.model !== '' ? sanitizeV5InlineText(raw.model, 48) : null
      const stubStartIso = String(raw.startedAt || '')
      const dedupeStartMs = parseIsoTimestampMs(dedupeMatch.startedAt)
      const stubStartMs = parseIsoTimestampMs(stubStartIso)
      const stubBelongsToSameWave =
        dedupeMatch.state !== 'done' &&
        Number.isFinite(stubStartMs) &&
        (!Number.isFinite(dedupeStartMs) ||
          (stubStartMs <= dedupeStartMs && dedupeStartMs - stubStartMs <= SAME_WAVE_STUB_MAX_SKEW_MS))
      const patched = {
        ...dedupeMatch,
        model: dedupeMatch.model || incomingModel || null,
        startedAt: stubBelongsToSameWave
          ? pickEarlierIso(dedupeMatch.startedAt, stubStartIso)
          : dedupeMatch.startedAt,
      }
      nextById.set(dedupeMatch.taskId, patched)
      continue
    }

    // Decide canonical taskId & previous record to merge against
    let canonicalId = incomingId
    let prev = exactPrev
    if (dedupeMatch) {
      if (matchIsStub && !incomingIsStub) {
        // Case B: Real specialist/worker supersedes stale `tc_frontdesk_*` stub in-place!
        prev = dedupeMatch
        nextById.delete(dedupeMatch.taskId)
        const oldIdx = orderedIds.indexOf(dedupeMatch.taskId)
        if (oldIdx >= 0) {
          orderedIds[oldIdx] = canonicalId
        }
      } else {
        // Case C: Two entries with same (primitive, name) -> merge cleanly into existing slot
        canonicalId = dedupeMatch.taskId
        prev = dedupeMatch
      }
    }

    const incomingModel =
      raw.model !== undefined && raw.model !== null && raw.model !== ''
        ? sanitizeV5InlineText(raw.model, 48)
        : null
    const model = incomingModel || prev?.model || null

    const rawUpdatedAt = String(raw.updatedAt || '')
    const prevUpdatedAt = String(prev?.updatedAt || '')
    const prevMs = parseIsoTimestampMs(prevUpdatedAt)
    const incMs = parseIsoTimestampMs(rawUpdatedAt)
    const prevIsNewer = Number.isFinite(prevMs) && Number.isFinite(incMs) && prevMs > incMs

    const prevDispatchId = String(prev?.dispatchId || '').trim()
    const incomingDispatchId = String(raw.dispatchId || '').trim()
    const sameDispatch = areSameWaveDispatch(prevDispatchId, incomingDispatchId)

    // Monotonic guard: NEVER let an older event revert a newer `done` task back to `running`/older wave,
    // and NEVER let an older wave's event overwrite a newer running wave!
    if (prev && !matchIsStub && prevIsNewer && (prev.state === 'done' || sameDispatch === false)) {
      if (incomingModel && !prev.model) {
        nextById.set(canonicalId, { ...prev, model: incomingModel })
      }
      continue
    }

    // Live working/running specialist ALWAYS supersedes stale `done` stub; also avoid reverting newer state with older snapshot
    let resolvedState = taskState
    if (prev && matchIsStub && prev.state === 'done' && taskState !== 'done') {
      resolvedState = taskState
    } else if (
      prev &&
      prev.state === 'running' &&
      taskState === 'done' &&
      incomingIsStub &&
      !isDispatchStubTaskId(prev.taskId)
    ) {
      resolvedState = 'running'
    } else if (
      prev &&
      !matchIsStub &&
      prevIsNewer &&
      (raw._fromStudioSpecialist || taskState === 'done')
    ) {
      resolvedState = prev.state
    }

    const isNewWave = Boolean(
      prev &&
        !matchIsStub &&
        !prevIsNewer &&
        (sameDispatch === false || (prev.state === 'done' && resolvedState !== 'done')),
    )

    const candidateVerb = sanitizeShortActionVerb(raw.actionVerb || raw.summary || '', {
      state: resolvedState,
      taskType: raw.taskType || '',
      primitive,
    })

    // Preserve richer/fresher live worker `turn_trace` actionVerb when an older or generic studioStatus snapshot arrives
    let actionVerb = candidateVerb
    if (
      !isNewWave &&
      prev &&
      prev.state === resolvedState &&
      resolvedState === 'running' &&
      prev.actionVerb &&
      (prevIsNewer || (raw._fromStudioSpecialist && !isGenericFallbackActionVerb(prev.actionVerb)))
    ) {
      actionVerb = prev.actionVerb
    } else if (resolvedState === 'done' && prev && prev.state !== 'done') {
      actionVerb = defaultActionVerbForTaskState('done', raw.taskType || '', primitive)
    }

    const swarmPayload = raw.swarm && typeof raw.swarm === 'object' ? raw.swarm : prev?.swarm
    if (swarmPayload) {
      mergeSwarmBoardSnapshot(swarmPayload, s)
    }

    const incomingStepCount =
      Number.isFinite(Number(raw.stepCount)) && Number(raw.stepCount) > 0
        ? Math.floor(Number(raw.stepCount))
        : undefined
    const stepCount =
      incomingStepCount !== undefined ? incomingStepCount : isNewWave ? undefined : prev?.stepCount

    const rawStartedAt = String(raw.startedAt || raw.updatedAt || '')
    let startedAt
    if (isNewWave) {
      // New wave (dispatchId changed or done -> active): reset timer cleanly to the new wave's start!
      startedAt = rawStartedAt
    } else if (matchIsStub && !incomingIsStub && prev?.startedAt) {
      // Only inherit stub's startedAt if it belongs to the same recent wave (never a stale morning stub)
      const prevStartMs = parseIsoTimestampMs(prev.startedAt)
      const rawStartMs = parseIsoTimestampMs(rawStartedAt)
      startedAt =
        Number.isFinite(prevStartMs) &&
        Number.isFinite(rawStartMs) &&
        rawStartMs - prevStartMs > SAME_WAVE_STUB_MAX_SKEW_MS
          ? rawStartedAt
          : pickEarlierIso(prev.startedAt, rawStartedAt)
    } else {
      startedAt = pickEarlierIso(prev?.startedAt || '', rawStartedAt)
    }
    const updatedAt = isNewWave
      ? rawUpdatedAt || rawStartedAt
      : pickNewerIso(prevUpdatedAt, rawUpdatedAt)
    const resolvedDispatchId = isNewWave
      ? incomingDispatchId
      : incomingDispatchId || prevDispatchId

    const normalized = {
      taskId: canonicalId,
      primitive,
      name,
      model,
      actionVerb,
      state: resolvedState,
      startedAt,
      updatedAt,
      clickable: primitive === 'swarm',
      ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}),
      ...(stepCount !== undefined ? { stepCount } : {}),
      ...(raw.postCount !== undefined
        ? { postCount: Math.max(0, Number(raw.postCount) || 0) }
        : prev?.postCount !== undefined
          ? { postCount: prev.postCount }
          : {}),
      ...(swarmPayload ? { swarm: swarmPayload } : {}),
    }
    nextById.set(canonicalId, normalized)
    if (!orderedIds.includes(canonicalId)) {
      orderedIds.push(canonicalId)
    }
  }

  s.backgroundTasks = orderedIds.map((id) => nextById.get(id)).filter(Boolean)
  return s.backgroundTasks
}

export function hydrateStudioSpecialistsIntoV5State(studioStatus, s = state) {
  const list = Array.isArray(studioStatus?.specialists) ? studioStatus.specialists : []
  if (list.length === 0) return false
  const normalizedTasks = []
  for (let idx = 0; idx < list.length; idx += 1) {
    const spec = list[idx]
    if (!spec || typeof spec !== 'object') continue
    if (spec.state === 'idle' && !spec.taskType && !spec.summary) continue
    const rawTaskType = String(spec.taskType || '')
    const pipeIdx = rawTaskType.indexOf('|')
    const rawPrimitive = pipeIdx >= 0 ? rawTaskType.slice(0, pipeIdx) : rawTaskType
    const rawModel = pipeIdx >= 0 ? rawTaskType.slice(pipeIdx + 1).trim() : ''
    const primitive = normalizeBackgroundTaskPrimitive(rawPrimitive)
    const taskState = normalizeBackgroundTaskState(spec.state)
    const startedAtCandidate = String(spec.dispatchId || '').trim()
    const isIsoDispatchId = Number.isFinite(parseIsoTimestampMs(startedAtCandidate))
    const startedAt = isIsoDispatchId
      ? startedAtCandidate
      : String(spec.updatedAt || studioStatus?.updatedAt || '')
    const semanticDispatchId = !isIsoDispatchId && startedAtCandidate ? startedAtCandidate : ''
    const postCount =
      primitive === 'swarm' && /^\d+$/.test(rawModel) ? Number(rawModel) : undefined
    if (postCount !== undefined && s.swarmBoardState) {
      s.swarmBoardState.postCount = Math.max(s.swarmBoardState.postCount || 0, postCount)
    }
    // NEVER use raw 150-char `spec.summary` task brief as `actionVerb`!
    // Pipe-encoded entries (`swarm|283`, `agent|Astra 6.3`, `cron|21:17:40`) carry short verbs (still length-guarded);
    // plain specialist dispatches (`analyze`, `draft`, `review`, `qa`, `audit`) map strictly to short 4–6 char verbs.
    const actionVerb =
      pipeIdx >= 0
        ? sanitizeShortActionVerb(spec.summary, {
            state: taskState,
            taskType: rawPrimitive,
            primitive,
          })
        : defaultActionVerbForTaskState(taskState, rawPrimitive, primitive)
    normalizedTasks.push({
      taskId: String(spec.role || `spec_${idx}`),
      primitive,
      name: String(spec.label || spec.role || primitive),
      model: rawModel || null,
      taskType: rawPrimitive,
      actionVerb,
      state: taskState,
      startedAt,
      updatedAt: String(spec.updatedAt || studioStatus?.updatedAt || ''),
      _fromStudioSpecialist: pipeIdx < 0,
      ...(semanticDispatchId ? { dispatchId: semanticDispatchId } : {}),
      ...(postCount !== undefined ? { postCount } : {}),
    })
  }
  if (normalizedTasks.length === 0) return false
  upsertBackgroundTasks(normalizedTasks, { replace: false }, s)
  return true
}

export function hydrateV5EventIntoState(evt, s = state) {
  if (!evt || typeof evt !== 'object') return { changed: false, kind: null }
  const p = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
  const envelopeKind = String(p?.kind || '')
  const isTeamActivity = envelopeKind === 'team_activity'
  const effectiveKind = isTeamActivity ? String(p.taskType || '') : envelopeKind
  const createdAt = String(evt.createdAt || p.updatedAt || p.timestamp || '')
  const seq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0

  if (effectiveKind === 'turn_trace') {
    const traceId = String(p.dispatchId || p.traceId || evt.id || `trace_${seq || Date.now()}`)
    const parsed =
      (Array.isArray(p.rows) ? p : null) ||
      tryParseJsonObject(p.summary) ||
      null
    if (!parsed || !Array.isArray(parsed.rows)) {
      return { changed: false, kind: null }
    }
    const turnKey = String(parsed.turnKey || p.waveId || p.turnKey || '')
    const normalizedRows = []
    for (let i = 0; i < parsed.rows.length; i += 1) {
      const r = parsed.rows[i]
      if (!r || typeof r !== 'object') continue
      if (r.elided === true || r.kind === 'elided') {
        const sum = sanitizeV5InlineText(r.summary || '', 180)
        normalizedRows.push({
          eventId: String(r.id || r.eventId || `elided_${traceId}_${i}`),
          turnKey,
          kind: 'elided',
          status: 'elided',
          elided: true,
          elidedCount: Number.isFinite(Number(r.elidedCount)) ? Number(r.elidedCount) : 0,
          verb: '',
          target: '',
          summary: sum,
          elidedText: sum.replace(/^…\s*/, ''),
          durationMs: null,
          startedAt: '',
          updatedAt: createdAt,
          seq,
        })
        continue
      }
      const kind = normalizeV5ProcessKind(r.kind)
      const status = normalizeV5ProcessStatus(r.status)
      const verb = sanitizeV5InlineText(r.verb, 60) || defaultV5ProcessVerb(kind, status)
      const target = sanitizeV5InlineText(r.target || '', 120)
      const summary =
        kind === 'thought'
          ? sanitizeV5ThoughtExcerpt(r.summary || target, 140)
          : sanitizeV5InlineText(r.summary || target, 180)
      normalizedRows.push({
        eventId: String(r.id || r.eventId || `${traceId}_${i}`),
        turnKey,
        kind,
        status,
        verb,
        target,
        summary,
        durationMs: parseOptionalDurationMs(r.durationMs),
        startedAt: String(r.startedAt || createdAt),
        updatedAt: String(r.updatedAt || createdAt),
        targetFileId: r.targetFileId || null,
        basename: r.basename ? sanitizeV5InlineText(r.basename, 120) : null,
        section: r.section ? sanitizeV5InlineText(r.section, 60) : null,
        page: Number.isInteger(Number(r.page)) && Number(r.page) > 0 ? Number(r.page) : null,
        canvasView: r.canvasView ? String(r.canvasView) : null,
        resumable: Boolean(r.resumable),
        seq,
      })
    }
    if (!s.s2dTurnTracesById || typeof s.s2dTurnTracesById !== 'object') {
      s.s2dTurnTracesById = {}
    }
    const isWorkerTrace =
      String(p.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(traceId)
    const lane = isWorkerTrace ? 'worker' : 'frontdesk'
    const stats = normalizeV5TurnTraceStats(parsed.stats || p.stats)
    s.s2dTurnTracesById[traceId] = {
      traceId,
      turnKey,
      lane,
      rows: normalizedRows,
      ...(stats ? { stats } : {}),
      updatedAt: createdAt,
      seq,
    }
    if (isWorkerTrace) {
      const workerRole = String(p.agentRole || evt.actor?.agentRole || '').trim()
      const workerLabel = String(
        p.agentLabel || evt.actor?.agentLabel || evt.actor?.name || workerRole || traceId,
      ).trim()
      const rawStatus = String(p.status || '').trim().toLowerCase()
      const anyRowRunning = normalizedRows.some((r) => r && r.status === 'running')
      const anyRowWaiting = normalizedRows.some((r) => r && r.status === 'waiting')
      const workerTaskState =
        rawStatus === 'done' || (!anyRowRunning && !anyRowWaiting && rawStatus !== 'working')
          ? 'done'
          : rawStatus === 'reviewing' || anyRowWaiting
            ? 'waiting'
            : 'running'
      const workerVerb = deriveWorkerVerbFromTraceRows(normalizedRows, workerTaskState)
      let workerStartedAt = createdAt
      for (const r of normalizedRows) {
        if (r && !r.elided && r.startedAt) {
          workerStartedAt = pickEarlierIso(workerStartedAt, r.startedAt)
        }
      }
      upsertBackgroundTasks(
        [
          {
            taskId: workerRole || traceId,
            dispatchId: traceId,
            primitive: 'agent',
            name: workerLabel,
            actionVerb: workerVerb,
            state: workerTaskState,
            startedAt: workerStartedAt,
            updatedAt: createdAt,
            ...(stats && stats.total > 0 ? { stepCount: stats.total } : {}),
          },
        ],
        { replace: false },
        s,
      )
    }
    return { changed: true, kind: isWorkerTrace ? 'background_tasks' : 'turn_trace', traceId }
  }

  if (effectiveKind === 'cli_thought') {
    const eventId = String(
      p.dispatchId || p.eventId || p.thoughtId || evt.id || `th_${seq || Date.now()}`,
    )
    const lane =
      String(p.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
        ? 'worker'
        : 'frontdesk'
    const parts = String(p.targetScope || '').split('|')
    const has4Part = parts.length >= 4 && V5_VALID_PROCESS_STATUSES.has(parts[1])
    const status = has4Part ? parts[1] : normalizeV5ProcessStatus(p.status)
    const durationMs = has4Part
      ? parseOptionalDurationMs(parts[3])
      : parseOptionalDurationMs(p.durationMs ?? p.targetScope)
    const verb = (has4Part && parts[2]) || defaultV5ProcessVerb('thought', status)
    const summary = sanitizeV5ThoughtExcerpt(isTeamActivity ? p.targetSection || p.summary : p.summary || p.fullText, 140)
    const fullText = sanitizeV5InlineText(isTeamActivity ? p.summary || p.targetSection : p.fullText || p.summary, 600)
    const startedAt =
      p.startedAt ||
      (durationMs !== null && Number.isFinite(Date.parse(createdAt))
        ? new Date(Date.parse(createdAt) - durationMs).toISOString()
        : createdAt)
    upsertS2dProcessRow(
      {
        eventId,
        turnKey: String(p.waveId || p.turnKey || ''),
        lane,
        kind: 'thought',
        status,
        verb,
        target: '',
        summary: summary || fullText,
        fullText: fullText || summary,
        durationMs,
        startedAt,
        updatedAt: createdAt,
        seq,
      },
      s,
    )
    return { changed: true, kind: 'process_event', eventId }
  }

  if (
    effectiveKind === 'process_event' ||
    effectiveKind === 'cli_action' ||
    effectiveKind === 'canvas_focus' ||
    effectiveKind === 'feedback'
  ) {
    const eventId = String(
      p.dispatchId || p.eventId || p.actionId || evt.id || `pe_${seq || Date.now()}`,
    )
    const lane =
      String(p.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
        ? 'worker'
        : 'frontdesk'
    const parts = String(p.targetScope || '').split('|')
    const has4Part = parts.length >= 4 && V5_VALID_PROCESS_STATUSES.has(parts[1])
    let processKind
    let status
    let verb
    let durationMs = null

    if (has4Part) {
      processKind = normalizeV5ProcessKind(parts[0], effectiveKind)
      status = parts[1]
      verb = sanitizeV5InlineText(parts[2], 60) || defaultV5ProcessVerb(processKind, status)
      durationMs = parseOptionalDurationMs(parts[3])
    } else if (!isTeamActivity && effectiveKind === 'process_event') {
      processKind = normalizeV5ProcessKind(p.processKind, effectiveKind)
      status = normalizeV5ProcessStatus(p.status)
      verb = sanitizeV5InlineText(p.verb, 60) || defaultV5ProcessVerb(processKind, status)
      durationMs = parseOptionalDurationMs(p.durationMs)
    } else {
      processKind = normalizeV5ProcessKind(parts[0] || p.category, effectiveKind)
      status = normalizeV5ProcessStatus(p.status)
      verb = sanitizeV5InlineText(parts[1] || p.verb, 60) || defaultV5ProcessVerb(processKind, status)
      durationMs = parseOptionalDurationMs(parts[2] ?? p.durationMs)
    }

    const target = sanitizeV5InlineText(isTeamActivity ? p.targetSection : p.target || p.targetSection, 120)
    const summary = sanitizeV5InlineText(p.summary || target, 200)
    upsertS2dProcessRow(
      {
        eventId,
        turnKey: String(p.waveId || p.turnKey || ''),
        lane,
        kind: processKind,
        status,
        verb,
        target,
        summary,
        fullText: summary,
        durationMs,
        targetFileId: p.targetFileId || null,
        startedAt: p.startedAt || createdAt,
        updatedAt: createdAt,
        seq,
      },
      s,
    )
    return { changed: true, kind: 'process_event', eventId }
  }

  if (effectiveKind === 'background_tasks') {
    const parsed = tryParseJsonObject(p.summary)
    const tasks = Array.isArray(p.tasks)
      ? p.tasks
      : Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.tasks)
          ? parsed.tasks
          : null
    if (tasks) {
      upsertBackgroundTasks(tasks, { replace: false }, s)
      return { changed: true, kind: 'background_tasks' }
    }
    return { changed: false, kind: null }
  }

  if (effectiveKind === 'swarm_snapshot' || effectiveKind === 'swarm_board_snapshot') {
    const rawSnap =
      (p.snapshot && typeof p.snapshot === 'object' ? p.snapshot : null) ||
      tryParseJsonObject(p.summary) ||
      (p.overview || p.roster || p.posts ? p : null)
    if (rawSnap && typeof rawSnap === 'object') {
      mergeSwarmBoardSnapshot(
        {
          ...rawSnap,
          updatedAt: rawSnap.updatedAt || createdAt,
        },
        s,
      )
      return { changed: true, kind: 'swarm_board' }
    }
    return { changed: false, kind: null }
  }

  if (effectiveKind === 'swarm_post' || effectiveKind === 'swarm_board_post') {
    const parsed = tryParseJsonObject(p.summary)
    const rawPost =
      (p.post && typeof p.post === 'object' ? p.post : null) ||
      (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null) ||
      (p.summary
        ? {
            seq: seq || (s.swarmBoardState?.posts?.length || 0) + 1,
            who: p.agentLabel || p.agentRole || 'member',
            detail: p.summary,
            preview: p.summary,
            tag: p.status === 'done' ? 'done' : '',
            timestamp: createdAt,
          }
        : null)
    const post = normalizeSwarmPost(rawPost, seq, createdAt)
    if (post) {
      mergeSwarmBoardSnapshot(
        {
          ...(rawPost?.swarmId ? { swarmId: rawPost.swarmId } : {}),
          ...(rawPost?.title ? { title: rawPost.title } : {}),
          ...(rawPost?.overview ? { overview: rawPost.overview } : {}),
          ...(Array.isArray(rawPost?.roster) ? { roster: rawPost.roster } : {}),
          posts: [post],
          updatedAt: createdAt,
        },
        s,
      )
      return { changed: true, kind: 'swarm_board' }
    }
    return { changed: false, kind: null }
  }

  return { changed: false, kind: null }
}

export function resetV5TurnTelemetryState(s = state) {
  s.s2dProcessRowsById = {}
  s.s2dProcessRowOrder = []
  s.s2dTurnTracesById = {}
  s.backgroundTasks = []
  s.swarmBoardState = null
  s.lastCanvasFocus = null
}

export function hydrateV5EventsBatch(events = [], studioStatus = null, s = state) {
  resetV5TurnTelemetryState(s)
  for (const evt of Array.isArray(events) ? events : []) {
    hydrateV5EventIntoState(evt, s)
  }
  if (studioStatus) {
    hydrateStudioSpecialistsIntoV5State(studioStatus, s)
  }
  return {
    s2dProcessRowsById: s.s2dProcessRowsById,
    s2dProcessRowOrder: s.s2dProcessRowOrder,
    s2dTurnTracesById: s.s2dTurnTracesById,
    backgroundTasks: s.backgroundTasks,
    swarmBoardState: s.swarmBoardState,
  }
}

// Hydrate persisted queued messages safely on initial module evaluation (no-op in Node without localStorage)
hydrateQueuedMessages()

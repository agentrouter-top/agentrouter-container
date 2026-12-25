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
  closeSse: null,
  sseStatus: 'idle', // 'idle' | 'connecting' | 'connected' | 'reconnecting'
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
  annotations = [],
  masterDoc = null,
} = {}) {
  const pid = project?.id || null
  state.chatProjectId = pid
  state.chatProject = project
  state.activeProjectId = pid
  state.activeProject = project
  state.activeFiles = Array.isArray(files) ? files : []
  state.annotations = Array.isArray(annotations) ? annotations : []
  state.previewProjectId = pid
  state.previewProject = project
  state.previewFiles = Array.isArray(files) ? files : []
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
  return Boolean(project.purgedAt) || project.status === 'cancelled' || project.status === 'completed'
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

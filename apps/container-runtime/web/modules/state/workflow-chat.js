// Workflow phase, stage/status display labels, chat event gating & staged attachment derivation.

import { getUsageSummary, isBillingEnabled, isProjectQuotaBlocked } from './billing-quota.js'
import {
  getStudioStatus,
  hasDeliverableFiles,
  hasPostStarterDeliverables,
  isBlankProject,
  isManualReleaseProject,
  isProjectClosed,
} from './project-slice.js'
import { NON_CHAT_EVENT_KINDS, state } from './store.js'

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

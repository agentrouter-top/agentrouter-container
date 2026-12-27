import {
  BID_DELIVERY_RECIPE_V1,
  type BridgeAgentProfileResponse,
  type ContainerDefinition,
  type Project,
  type ProjectEvent,
  type SpecialistRoleProfile,
} from '@agentrouter-top/container-protocol'
import {
  DEFAULT_GENERIC_SPECIALISTS,
  resolveTeamSpecialists,
  type StudioDispatchRequest,
  type StudioDispatchTaskType,
} from './types.ts'
import { sanitizeCustomerBodyForWatchPrompt } from './slash-isolation.ts'

export function isExplicitArtifactEditOrAnalysisDirective(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false

  const pureGreetingOrStatus =
    /^(你好|您好|谢谢|多谢|感谢|在吗|进度怎么样[？?]?|好了吗[？?]?|怎么收费[？?]?|多少钱[？?]?|hi|hello|thanks|thank you)[!！。.~～?？\s]*$/i
  if (pureGreetingOrStatus.test(trimmed)) {
    return false
  }

  const directivePattern =
    /(修改|调整|改写|重写|补充|完善|增加|新增|删除|去掉|替换|优化|重构|拆分|合并|编制|起草|撰写|生成|制定|分析|拆解|审阅|核对|核实|润色|更新|重新组织|结构调整|调整结构|章节调整|目录调整|\b(revise|rewrite|restructure|edit|draft|modify|replace|update\s+section|add\s+section|remove\s+section|analyze|review\s+and\s+revise)\b)/i

  const textOnlyDisclaimer =
    /(只需文字解答|仅文字回复|仅文字解答|只文字回复|只做文字解答|文字解答即可|文字回复即可|纯咨询)/i
  const contrastivePositiveEdit =
    /(?:但|但是|不过|而是|只要|只把|请帮我|麻烦).{0,20}(?:修改|调整|改写|重写|补充|完善|增加|新增|删除|去掉|替换|优化|重构|生成|更新|revise|rewrite|edit)/i
  if (textOnlyDisclaimer.test(trimmed) && !contrastivePositiveEdit.test(trimmed)) {
    return false
  }

  // Split into sentence/clause segments (preserving trailing ?/？) so a negated clause like
  // "不需要修改第1章，但请帮我修改第3章的报价表。" still detects the positive edit clause.
  const rawClauses = trimmed
    .split(/(?<=[，,。；;！？!?])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const clauses = rawClauses.length > 0 ? rawClauses : [trimmed]

  const negativeEditClausePattern =
    /(?:不需要|暂不需要|无需|不用|不必|无须|不要|暂不|先不)(?:再)?(?:修改|改写|改动|改稿|调整|生成|制作)|(?:不用|无需|不)改稿|(?:不|不用|无需)改文档/i
  const pricingOrFeeMetaQuestion =
    /(怎么收费|怎么计费|如何收费|如何计费|怎么算|如何算|多少钱|收费标准|要付费|另收费|额外收费|收费吗|扣费|价格|how much|what does it cost)/i
  const howToQuestionPattern =
    /(?:(?:如何|怎么|怎样).{0,20}(?:修改|调整|改写|重写|补充|完善|删除|去掉|替换|导出|下载|保存|使用|操作|查看|打开|上传|计费|收费|算|生成)|\b(?:how\s+to\s+(?:export|download|use|edit|modify)|how\s+do\s+i)\b)/i
  const statusOrChecklistQuestionPattern =
    /(?:工作时间|营业时间|几点到几点|什么时候|方便吗|可以吗|行吗|支持吗|能导出吗|能修改吗|可以修改吗|能改吗|可以改吗|主要应?核对哪些|需要核对哪些|应该核对哪些|核对哪些要素|有哪些要素|注意什么|有哪些注意事项|什么意思|怎么回事|为什么还没|怎么还没|还没更新|进度怎样|进度怎么样|一般怎么|通常怎么|通常是怎样|是怎么.*的|是如何.*的|怎么工作的|什么原理|\b(?:when\s+will|why\s+hasn't|why\s+has\s+it\s+not|how\s+does\s+.*\s+generate)\b)/i
  const capabilityQuestionSuffix =
    /(?:能|可以|能不能|可不可以|是否可以|是否能)[^，,。；;]{0,20}(?:修改|调整|改写|重写|补充|导出|下载|删除|替换|生成|改)[^，,。；;]{0,8}(?:吗|嘛|么)[？?]?$/i
  const directPoliteEditInQuestion =
    /(?:请(?!问)|帮我|帮忙|麻烦|请您(?!问)|请你(?!问))\s*(?:把|将|修改|调整|改写|重写|补充|完善|更新|删除|替换|生成)/
  const hasDirectImperativePrefix =
    /(?:请(?!问)|帮我|帮忙|麻烦|请您(?!问)|请你(?!问)|(?:^|[，,。；;\s])(?!.*(?:如何|怎么|怎样|能否|可以|能不能).{0,6}(?:把|将))(?:把|将)|按要求|根据.*(?:修改|调整|补充|生成|改写|重写)|重新(?:撰写|生成|整理|编写|修改)|立即|马上)/

  for (const rawClause of clauses) {
    const clause = rawClause
      .replace(/^(?:但|但是|不过|可是|然而|而是|另外|顺便|还有|只要|只把|只要把|只要将)\s*/, '')
      .trim()
    if (!clause) continue

    if (negativeEditClausePattern.test(clause)) {
      continue
    }
    if (pricingOrFeeMetaQuestion.test(clause)) {
      continue
    }
    if (howToQuestionPattern.test(clause) && !hasDirectImperativePrefix.test(clause)) {
      continue
    }
    if (statusOrChecklistQuestionPattern.test(clause) && !directPoliteEditInQuestion.test(clause)) {
      continue
    }
    if (capabilityQuestionSuffix.test(clause) && !directPoliteEditInQuestion.test(clause)) {
      continue
    }
    if (
      /^如果.*(?:怎么|多少|要|会|吗|[？?]$)/.test(clause) &&
      !hasDirectImperativePrefix.test(clause)
    ) {
      continue
    }

    if (clause.includes('【引用修订】') || clause.includes('【引用共享空间】')) {
      return true
    }
    if (directivePattern.test(clause)) {
      return true
    }
  }

  return false
}

export const INTERNAL_XML_TAG_NAMES = [
  'think',
  'thought',
  'workspace_hint',
  'directory_index',
  'meeting_handoff_hint',
  'dual_pool_notice',
  'entitlement_notice',
  'office_verify_result',
  'agent_mesh_message',
  'external_ingest_hint',
] as const

const INTERNAL_XML_PAIR_REGEXES: readonly RegExp[] = INTERNAL_XML_TAG_NAMES.map(
  (tag) => new RegExp(`<${tag}\\b[^>]*>(?:(?!<\\/?${tag}\\b)[\\s\\S])*?<\\/${tag}\\s*>`, 'gi'),
)
const INTERNAL_XML_TAG_GROUP = INTERNAL_XML_TAG_NAMES.join('|')
const INTERNAL_XML_UNCLOSED_RE = new RegExp(`<(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*>[\\s\\S]*$`, 'gi')
const INTERNAL_XML_STRAY_RE = new RegExp(`<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*>`, 'gi')
const INTERNAL_XML_TRUNCATED_RE = new RegExp(`<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*$`, 'gi')

export function stripInternalXmlTags(raw: string): string {
  let text = raw
  let prev: string
  do {
    prev = text
    for (const pairRe of INTERNAL_XML_PAIR_REGEXES) {
      pairRe.lastIndex = 0
      text = text.replace(pairRe, ' ')
    }
  } while (text !== prev)
  INTERNAL_XML_UNCLOSED_RE.lastIndex = 0
  text = text.replace(INTERNAL_XML_UNCLOSED_RE, ' ')
  INTERNAL_XML_STRAY_RE.lastIndex = 0
  text = text.replace(INTERNAL_XML_STRAY_RE, ' ')
  INTERNAL_XML_TRUNCATED_RE.lastIndex = 0
  text = text.replace(INTERNAL_XML_TRUNCATED_RE, ' ')
  return text
}

export function sanitizeWatchCustomerSummary(
  raw: string | null | undefined,
  specialistLabel?: string,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
): string {
  if (!raw) return ''
  let text = String(raw).trim()
  if (!text) return ''

  // Strip any leaked internal XML blocks/tags before truncation or JSON serialization
  text = stripInternalXmlTags(text).trim()
  if (!text) return ''

  // Strip duplicate leading [Role] / [QA Round N Rewrite] tags and internal taskType prefixes
  text = text.replace(/^\[(?:QA\s+Round\s+\d+\s+Rewrite|[^\]]{1,40})\]\s*/i, '')
  text = text.replace(/^(?:analyze|draft|revise|propose_vault|assemble|custom)\s*[:：]\s*/i, '')
  if (specialistLabel) {
    const escapedLabel = specialistLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = text.replace(new RegExp(`^${escapedLabel}\\s*[:：]?\\s*`), '')
  }

  // Map internal Wave / Safety-net English dispatch boilerplate to clean customer-facing Chinese
  if (/^Wave\s+[A-Za-z0-9_-]+\s+specialists\s+completed/i.test(text)) {
    return '各专才已完成协作，正在合并成果并生成交付版本'
  }
  if (/^Review\s+Phase-1\s+specialist\s+outputs/i.test(text)) {
    return '正在复核各专才产出质量与一致性'
  }
  if (/^Safety-net\s+dispatch:\s*customer\s+approved/i.test(text)) {
    return '已确认方案，正在推进正式成果制作与交付'
  }
  if (/^Safety-net\s+dispatch:\s*customer\s+requested\s+revisions\s+on\s+deliverable_bundle/i.test(text)) {
    const match = text.match(/requested changes:\s*(.+)$/i)
    text = match?.[1] ? `根据修改意见修订交付成果：${match[1]}` : '正在根据修改意见修订交付成果'
  } else if (/^Safety-net\s+dispatch:\s*customer\s+requested\s+revisions\s+on\s+approval_gate/i.test(text)) {
    const match = text.match(/requested outline adjustments:\s*(.+)$/i)
    text = match?.[1] ? `根据调整意见更新方案大纲：${match[1]}` : '正在根据调整意见更新方案大纲'
  } else if (/^Safety-net\s+annotation\s+teamwork\s+dispatch/i.test(text)) {
    const match = text.match(/\):\s*(.+)$/)
    const detail = match?.[1] && !/Address customer annotations/i.test(match[1]) ? match[1] : ''
    text = detail ? `正在处理文稿批注修订：${detail}` : '正在处理文稿批注并生成修订版本'
  } else if (/^Safety-net\s+dispatch:\s*customer\s+uploaded\s+project\s+materials/i.test(text)) {
    const filesMatch = text.match(/project\s+materials\s*\(([^)]+)\)/i)
    const noteMatch = text.match(/Customer note:\s*(.+)$/i)
    const parts: string[] = []
    if (filesMatch?.[1]) parts.push(`已接收项目资料（${filesMatch[1]}），正在分析整理`)
    else parts.push('已接收项目资料，正在分析整理')
    if (noteMatch?.[1]) parts.push(noteMatch[1])
    text = parts.join('：')
  } else if (/^Safety-net\s+artifact\s+edit\s+dispatch/i.test(text)) {
    text = text.replace(
      /^Safety-net\s+artifact\s+edit\s+dispatch(?:\s*:\s*customer\s+requested[^—–-]*)?\s*[—–:-]\s*/i,
      '',
    )
  } else {
    text = text
      .replace(/\bSafety-net[^:：\n]*[:：]\s*(?:customer\s+requested[^—–\n-]*[—–-]\s*)?/gi, '')
      .replace(/\bSafety-net[^:：\n]*[:：]?[ \t]*/gi, '')
  }

  // Strip redundant parenthesized raw role slugs before mapping standalone role IDs
  text = text.replace(/[ \t]*\(\s*`[a-z][a-z0-9_-]*`\s*\)/g, '')

  // Unwrap markdown links pointing to local AgentTeam/file paths, then strip bare local paths & internal prefixes
  text = text
    .replace(/\[([^\]]+)\]\((?:file:\/\/\/[^)\s]+|[A-Za-z]:[/\\]AgentTeam[^)\s]+)\)/gi, '$1')
    .replace(/file:\/\/\/[^\s)\]>]+/gi, '')
    .replace(/[A-Za-z]:[/\\]AgentTeam[^\s)\]>]+/gi, '')
    .replace(/\bWave\s+[A-Za-z0-9_-]+\b[ \t]*/gi, '')
    .replace(/\bworking\/specialists\/[A-Za-z0-9_/-]*/gi, '协作草稿')
    .replace(/\bworking\/specialists\/?/gi, '协作草稿')
    .replace(/\bdeliverables\/(?:v\d+\.\d+\/)?/gi, '')
    .replace(/\binputs\/(?:voice\/)?/gi, '')
    .replace(/\bworking\/(?=[A-Za-z0-9_.-])/gi, '')
    .replace(/\bv\d+\.\d+\/(?=\S)/gi, '')
    .replace(/\bcontainer_[a-z_]+\b/gi, '')
    .replace(/\bcloud_mcp\b/gi, '')
    .replace(/未下载本地/g, '')
    .replace(/\bprj_[a-zA-Z0-9_-]+\b/g, '当前项目')
    .replace(/\bfil_[a-zA-Z0-9-]+\b/g, '当前文档')
    .replace(/\bann_[a-zA-Z0-9-]+\b/g, '')
    .replace(/\.(?:markdown|md)(?=$|[\s》」』)）"'`\]，,。.;；:：!?！？])/gi, '')
    .replace(/\(?creditHoldId=[a-zA-Z0-9_-]+\)?/gi, '')
    .replace(/\(?revision[ \t]+creditHoldId=[a-zA-Z0-9_-]+\)?/gi, '')
    .replace(/\b(?:card|hold)[ \t]+(?:crd|hld)_[a-zA-Z0-9_-]+\b/gi, '')
    .replace(/\b(?:crd|hld)_[a-zA-Z0-9_-]+\b/g, '')
    .replace(/[（(][^()（）\n]*(?:内测(?:体验)?期[^()（）\n]*免费|免费[ \t]*¥0)[^()（）\n]*[)）]/g, '')
    .replace(/(?:当前)?内测(?:体验)?期(?:内)?(?:初稿[、，,与和]?修改[、，,与和]?验收)?(?:全部)?(?:免费[ \t]*(?:¥0)?|¥0)/g, '')
    .replace(/免费[ \t]*¥0/g, '')

  // Map raw role slugs and deliverable role enums to clean Chinese display labels
  const roleMap = new Map<string, string>()
  for (const s of [
    ...DEFAULT_GENERIC_SPECIALISTS,
    ...(BID_DELIVERY_RECIPE_V1.agentProfile?.specialists ?? []),
    ...(specialists ?? []),
  ]) {
    roleMap.set(s.id, s.label)
  }
  for (const [roleId, roleLabel] of roleMap.entries()) {
    const escapedId = roleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = text.replace(new RegExp(`\`?\\b${escapedId}\\b\`?`, 'g'), roleLabel)
  }
  text = text
    .replace(/`?\bprimary_deliverable\b`?/g, '主交付文件')
    .replace(/`?\bqa_report\b`?/g, '质量核验报告')

  // Clean empty parentheses and whitespace while preserving line breaks (\n)
  text = text
    .replace(/\([ \t]*\)|（[ \t]*）/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[ \t·•，,、。.;；:：-]+|[ \t·•，,、;；-]+$/g, '')
    .trim()

  return text
}

/**
 * Minimal deterministic safety-net detector: ONLY handles explicit structured `card_response`
 * workflow transitions (`approval_gate` approved/revision, `deliverable_bundle` `request_changes`).
 * Fragile keyword-guessing heuristics and raw annotation/file auto-dispatches have been removed
 * in favor of native CLI Agent judgment and explicit staged-context submission.
 */
export function detectSafetyNetDispatch(
  newCustomerEvents: readonly ProjectEvent[],
  options?: {
    project?: Pick<Project, 'workflowMode'> & Partial<Pick<Project, 'uploadUnlocked'>>
    hasNonVoiceInputs?: boolean
    hasDeliverableOrWorkingArtifacts?: boolean
    workerRunningNow?: boolean
  },
): StudioDispatchRequest | null {
  for (let i = newCustomerEvents.length - 1; i >= 0; i -= 1) {
    const evt = newCustomerEvents[i]
    if (!evt || evt.actor.role !== 'customer') continue
    const p = evt.payload
    if (p.kind !== 'card_response') continue

    if (p.cardType === 'approval_gate' && p.action === 'approve') {
      if (options?.project?.workflowMode === 'consult' && !options.hasNonVoiceInputs) {
        continue
      }
      const holdNote = p.creditHoldId ? ` (creditHoldId=${p.creditHoldId})` : ''
      const commentNote = p.comment ? ` — customer note: ${p.comment}` : ''
      return {
        taskType: 'draft',
        summary: `Customer approved approval_gate card ${p.cardId}${holdNote}${commentNote}. Proceed with deliverable production and publish via container_publish_deliverables.`,
        requestedAt: new Date().toISOString(),
        triggerEventSeqs: [evt.seq],
        source: 'safety_net',
      }
    }

    if (p.cardType === 'deliverable_bundle' && p.action === 'request_changes') {
      const holdNote = p.creditHoldId ? ` (revision creditHoldId=${p.creditHoldId})` : ''
      const attachNote =
        p.attachmentFileIds && p.attachmentFileIds.length > 0
          ? ` (attachments: ${p.attachmentFileIds.join(', ')})`
          : ''
      const commentNote = p.comment ? ` — requested changes: ${p.comment}` : ''
      return {
        taskType: 'revise',
        summary: `Customer requested revisions on deliverable_bundle card ${p.cardId}${holdNote}${attachNote}${commentNote}. Execute revisions and publish updated deliverables.`,
        requestedAt: new Date().toISOString(),
        triggerEventSeqs: [evt.seq],
        source: 'safety_net',
      }
    }

    if (p.cardType === 'approval_gate' && p.action === 'request_revision') {
      const commentNote = p.comment ? ` — requested outline adjustments: ${p.comment}` : ''
      return {
        taskType: 'revise',
        summary: `Customer requested revisions on approval_gate card ${p.cardId}${commentNote}. Update plan/scope and post revised approval_gate.`,
        requestedAt: new Date().toISOString(),
        triggerEventSeqs: [evt.seq],
        source: 'safety_net',
      }
    }
  }

  return null
}

export interface StructuredPreviewContext {
  eventSeq?: number
  previewProjectId?: string
  previewProjectTitle?: string
  moduleId?: string
  modulePath?: string
  sectionTitle?: string
  annotationId?: string
}

function sanitizePreviewField(raw: unknown, maxLen = 200): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function readPreviewFieldsFromRecord(
  record: Record<string, unknown> | null | undefined,
): Omit<StructuredPreviewContext, 'eventSeq' | 'annotationId'> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {}
  const nested =
    (record.previewContext &&
    typeof record.previewContext === 'object' &&
    !Array.isArray(record.previewContext)
      ? (record.previewContext as Record<string, unknown>)
      : null) ??
    (record.preview && typeof record.preview === 'object' && !Array.isArray(record.preview)
      ? (record.preview as Record<string, unknown>)
      : null)

  const previewProjectId =
    sanitizePreviewField(record.previewProjectId, 128) ??
    sanitizePreviewField(nested?.previewProjectId, 128) ??
    sanitizePreviewField(nested?.projectId, 128)
  const previewProjectTitle =
    sanitizePreviewField(record.previewProjectTitle, 200) ??
    sanitizePreviewField(nested?.previewProjectTitle, 200) ??
    sanitizePreviewField(nested?.projectTitle, 200)
  const moduleId =
    sanitizePreviewField(record.moduleId, 160) ?? sanitizePreviewField(nested?.moduleId, 160)
  const modulePath =
    sanitizePreviewField(record.modulePath, 300) ?? sanitizePreviewField(nested?.modulePath, 300)
  const sectionTitle =
    sanitizePreviewField(record.sectionTitle, 240) ?? sanitizePreviewField(nested?.sectionTitle, 240)

  return {
    ...(previewProjectId ? { previewProjectId } : {}),
    ...(previewProjectTitle ? { previewProjectTitle } : {}),
    ...(moduleId ? { moduleId } : {}),
    ...(modulePath ? { modulePath } : {}),
    ...(sectionTitle ? { sectionTitle } : {}),
  }
}

function hasAnyPreviewField(
  ctx: Omit<StructuredPreviewContext, 'eventSeq' | 'annotationId'>,
): boolean {
  return Boolean(ctx.previewProjectId || ctx.moduleId || ctx.modulePath || ctx.sectionTitle)
}

export function extractPreviewContextsFromEvent(event: ProjectEvent): StructuredPreviewContext[] {
  const results: StructuredPreviewContext[] = []
  const p = event.payload

  if (p.kind === 'text') {
    const meta = p.meta && typeof p.meta === 'object' ? (p.meta as Record<string, unknown>) : null
    const top = readPreviewFieldsFromRecord(meta)
    if (hasAnyPreviewField(top)) {
      results.push({ eventSeq: event.seq, ...top })
    }
    const rawItems =
      (Array.isArray(meta?.stagedAnnotations) ? meta.stagedAnnotations : null) ??
      (Array.isArray(meta?.annotations) ? meta.annotations : null)
    if (rawItems) {
      for (const item of rawItems) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const sub = readPreviewFieldsFromRecord(rec)
        const annotationId = sanitizePreviewField(rec.annotationId ?? rec.id, 128)
        if (hasAnyPreviewField(sub)) {
          results.push({
            eventSeq: event.seq,
            ...(annotationId ? { annotationId } : {}),
            ...sub,
          })
        }
      }
    }
    return results
  }

  if (p.kind === 'annotation') {
    const loc = p.anchor.locator
    const customFields = readPreviewFieldsFromRecord(loc.custom)
    const sectionTitle = customFields.sectionTitle ?? sanitizePreviewField(loc.sectionTitle, 240)
    const modulePath = customFields.modulePath ?? sanitizePreviewField(loc.blockPath, 300)
    const combined: Omit<StructuredPreviewContext, 'eventSeq' | 'annotationId'> = {
      ...customFields,
      ...(modulePath ? { modulePath } : {}),
      ...(sectionTitle ? { sectionTitle } : {}),
    }
    if (hasAnyPreviewField(combined)) {
      results.push({
        eventSeq: event.seq,
        annotationId: p.annotationId,
        ...combined,
      })
    }
    return results
  }

  if (p.kind === 'card_response') {
    const valFields = readPreviewFieldsFromRecord(p.values)
    if (hasAnyPreviewField(valFields)) {
      results.push({ eventSeq: event.seq, ...valFields })
    }
    return results
  }

  return results
}

function formatPreviewContextInline(ctx: StructuredPreviewContext): string {
  const parts: string[] = []
  if (ctx.previewProjectId) parts.push(`previewProjectId=${ctx.previewProjectId}`)
  if (ctx.previewProjectTitle) {
    parts.push(`previewProjectTitle=${JSON.stringify(ctx.previewProjectTitle)}`)
  }
  if (ctx.moduleId) parts.push(`moduleId=${ctx.moduleId}`)
  if (ctx.modulePath) parts.push(`modulePath=${ctx.modulePath}`)
  if (ctx.sectionTitle) parts.push(`sectionTitle=${JSON.stringify(ctx.sectionTitle)}`)
  if (ctx.annotationId) parts.push(`annotationId=${ctx.annotationId}`)
  return parts.join(' ')
}

export function formatEventForPrompt(event: ProjectEvent): string {
  const header = `- Event #${event.seq} (${event.createdAt}) by ${event.actor.role}:${event.actor.id}`
  const p = event.payload
  if (p.kind === 'text') {
    const attachNote =
      p.attachments.length > 0
        ? `\n  Attachments: ${p.attachments.map(a => `${a.filename} (${a.fileId}, kind=${a.kind ?? 'file'}${a.durationMs !== undefined ? `, durationMs=${a.durationMs}` : ''}, ${a.bytes} bytes)`).join(', ')}`
        : ''
    const meta = p.meta && typeof p.meta === 'object' ? (p.meta as Record<string, unknown>) : null
    const stagedAnns = Array.isArray(meta?.stagedAnnotationIds)
      ? (meta!.stagedAnnotationIds as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
    const stagedFiles = Array.isArray(meta?.stagedFileIds)
      ? (meta!.stagedFileIds as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
    const previewContexts = extractPreviewContextsFromEvent(event)
    const stagedNoteParts: string[] = []
    for (const ctx of previewContexts) {
      const inline = formatPreviewContextInline(ctx)
      if (inline) {
        stagedNoteParts.push(`\n  PreviewContext: ${inline}`)
      }
    }
    if (stagedAnns.length > 0) {
      stagedNoteParts.push(
        `\n  StagedAnnotationIds (${stagedAnns.length}): ${JSON.stringify(stagedAnns)} — inspect via container_list_annotations and resolve via container_resolve_annotations`,
      )
    }
    if (stagedFiles.length > 0) {
      stagedNoteParts.push(
        `\n  StagedFileIds (${stagedFiles.length}): ${JSON.stringify(stagedFiles)} — inspect via container_space_read (or container_space_fetch_local for binaries)`,
      )
    }
    const safeBody =
      event.actor.role === 'customer' ? sanitizeCustomerBodyForWatchPrompt(p.body) : p.body
    return `${header} [text]\n  ${safeBody.replace(/\r?\n/g, '\n  ')}${attachNote}${stagedNoteParts.join('')}`
  }
  if (p.kind === 'card_response') {
    const parts: string[] = [
      `${header} [card_response] cardId=${p.cardId} cardType=${p.cardType} action=${p.action}`,
    ]
    if (p.comment) parts.push(`  Comment: ${p.comment}`)
    if (p.values && Object.keys(p.values).length > 0) {
      parts.push(`  Values: ${JSON.stringify(p.values)}`)
    }
    if (p.approvedItemIds && p.approvedItemIds.length > 0) {
      parts.push(`  ApprovedItemIds: ${JSON.stringify(p.approvedItemIds)}`)
    }
    if (p.attachmentFileIds && p.attachmentFileIds.length > 0) {
      parts.push(`  AttachmentFileIds: ${JSON.stringify(p.attachmentFileIds)}`)
    }
    if (p.chargedCredits !== undefined) {
      parts.push(`  ChargedCredits: ${p.chargedCredits}`)
    }
    if (p.creditHoldId) {
      parts.push(`  CreditHoldId: ${p.creditHoldId}`)
    }
    if (p.vaultCommitIds && p.vaultCommitIds.length > 0) {
      parts.push(`  VaultCommitIds: ${JSON.stringify(p.vaultCommitIds)}`)
    }
    return parts.join('\n')
  }
  if (p.kind === 'milestone') {
    return `${header} [milestone] stage=${p.stageId} status=${p.status} label=${p.label}`
  }
  if (p.kind === 'annotation') {
    const loc = p.anchor.locator
    const parts = [
      `${header} [annotation] annotationId=${p.annotationId} preset=${p.presetId} (${p.presetLabel}) intent=${p.intent} status=${p.status}`,
      `  Target: ${p.anchor.targetKind}:${p.anchor.targetId} (locatorKind=${loc.kind})`,
    ]
    const previewMeta = readPreviewFieldsFromRecord(loc.custom)
    if (previewMeta.previewProjectId || previewMeta.moduleId || previewMeta.modulePath) {
      const inline = formatPreviewContextInline(previewMeta)
      if (inline) parts.push(`  PreviewContext: ${inline}`)
    }
    if (loc.blockPath) parts.push(`  BlockPath: ${loc.blockPath}`)
    if (loc.sectionTitle) parts.push(`  Section: ${loc.sectionTitle}`)
    if (loc.page !== undefined) parts.push(`  Page: ${loc.page}`)
    if (loc.cellRef) parts.push(`  CellRef: ${loc.cellRef}`)
    if (loc.exact) parts.push(`  Quoted: ${loc.exact.replace(/\r?\n/g, ' ')}`)
    if (p.comment) parts.push(`  Comment: ${p.comment.replace(/\r?\n/g, ' ')}`)
    return parts.join('\n')
  }
  if (p.kind === 'annotation_batch') {
    const parts = [
      `${header} [annotation_batch] batchId=${p.batchId} count=${p.annotationIds.length} annotationIds=${JSON.stringify(p.annotationIds)}`,
    ]
    if (p.triageDecision) parts.push(`  TriageDecision: ${p.triageDecision}`)
    if (p.summary) parts.push(`  Summary: ${p.summary.replace(/\r?\n/g, ' ')}`)
    return parts.join('\n')
  }
  if (p.kind === 'annotation_resolution') {
    const parts = [
      `${header} [annotation_resolution] status=${p.status} annotationIds=${JSON.stringify(p.annotationIds)}`,
    ]
    if (p.triageDecision) parts.push(`  TriageDecision: ${p.triageDecision}`)
    if (p.specialistRole) parts.push(`  SpecialistRole: ${p.specialistRole}`)
    if (p.note) parts.push(`  Note: ${p.note.replace(/\r?\n/g, ' ')}`)
    return parts.join('\n')
  }
  if (p.kind === 'coordinator_receipt') {
    return `${header} [coordinator_receipt] stage=${p.stage}${p.summary ? ` summary=${p.summary}` : ''}`
  }
  if (p.kind === 'team_activity') {
    return `${header} [team_activity] role=${p.agentRole} status=${p.status} summary=${p.summary}`
  }
  if (p.kind === 'agent_handoff') {
    return `${header} [agent_handoff] ${p.fromRole} -> ${p.toRole}: ${p.reason}`
  }
  if (p.kind === 'agent_challenge') {
    return `${header} [agent_challenge] challenger=${p.challengerRole} target=${p.targetRole} outcome=${p.outcome} round=${p.round} issue=${p.issueSummary}`
  }
  if (p.kind === 'canvas_activity') {
    return `${header} [canvas_activity] role=${p.agentRole} action=${p.action}${p.filename ? ` file=${p.filename}` : ''}`
  }
  if (p.kind === 'file_updated') {
    return `${header} [file_updated] fileId=${p.fileId} filename=${p.filename}${p.version ? ` version=${p.version}` : ''}`
  }
  if (p.kind === 'signal_received') {
    return [
      `${header} [signal_received] eventType=${p.eventType} severity=${p.severity} subject=${p.subject} dedupeKey=${p.dedupeKey} traceId=${p.traceId} caseId=${p.caseId} coalesced=${p.coalesced} occurrenceCount=${p.occurrenceCount}`,
      `  Payload: ${JSON.stringify(p.payload)}`,
    ].join('\n')
  }
  if (p.kind === 'subagent_tree') {
    return `${header} [subagent_tree] root=${p.rootConversationId} tier=${p.tier} totalNodes=${p.totalNodes} truncated=${p.truncated}`
  }
  return `${header} [card] cardId=${p.cardId} type=${p.card.type} status=${p.status}`
}

export function appendContainerContextLines(lines: string[], container: ContainerDefinition): void {
  lines.push('')
  lines.push('## Container Definition Context')
  lines.push(`- Container: ${container.name} (\`${container.id}\` v${container.version})`)
  lines.push(`- Description: ${container.description}`)
  if (container.branding.locale) {
    lines.push(`- Locale: ${container.branding.locale}`)
  }
  if (container.stages.length > 0) {
    lines.push(
      `- Workflow Stages: ${container.stages.map(s => `${s.id} (${s.label})`).join(' -> ')}`,
    )
  }
  if (container.pricingPolicy) {
    const pp = container.pricingPolicy
    lines.push(
      `- Pricing Policy: billingMode=${pp.billingMode}, ${pp.creditsPerYuan} credits = 1 ${pp.currency}, holdOnApprovalGate=${pp.holdOnApprovalGate}, settleOnDeliverablePublish=${pp.settleOnDeliverablePublish}`,
    )
    if (pp.usageQuota?.enabled) {
      const uq = pp.usageQuota
      lines.push(
        `- Usage Quota: includedTokensPerProject=${uq.includedTokensPerProject}, overageMode=${uq.overageMode}, overageRate=${uq.overageCreditsPerUnit} credits / ${uq.overageUnitTokens} billable tokens`,
      )
    }
    if (pp.monthlyPlans && pp.monthlyPlans.length > 0) {
      lines.push(
        `- Monthly Pass Plans: ${pp.monthlyPlans.map((p) => `${p.label} (¥${(p.priceCredits / pp.creditsPerYuan).toFixed(0)} / ${p.monthlyTokens.toLocaleString('en-US')} tokens)`).join('; ')}`,
      )
    }
    if (pp.outcomeFees && pp.billingMode !== 'payg') {
      const of = pp.outcomeFees
      lines.push(
        `- Outcome Fees: analysis=${of.analysisCredits}, initialDraft=${of.initialDraftCredits}, includedFreeRevisions=${of.includedFreeRevisions}, revisionRequest=${of.revisionRequestCredits}, finalAcceptance=${of.finalAcceptanceCredits}`,
      )
    }
  }
}


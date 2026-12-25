// Generic Multi-Agent Workroom UX Components (3-Tier Presentation):
//   - L1 Ephemeral Inline Status (`#coordinator-receipt-card.l1-inline-status`)
//   - L2 Collapsible Teamwork Summary Bar (`#live-team-bar`)
//   - L2 Bounded Expandable Teamwork Trace (`#live-ops-feed`)
// 100% domain-agnostic: reads specialist definitions exclusively from `definition?.agentProfile?.specialists`.

import { formatCompactTokens, formatTime, isPaygContainer, state } from './state.js'
import { registerCommerceAdapters, selectTeamTelemetryPolicy } from '../kit/commerce-kit.js'

export const COORDINATOR_STAGES = [
  { id: 'received', label: '正在接收需求' },
  { id: 'triaging', label: '正在查看需求' },
  { id: 'dispatching', label: '协作团队处理中' },
  { id: 'replying', label: '正在整理回复' },
]

export const SPECIALIST_STATE_LABELS = {
  idle: '待命',
  queued: '排队中',
  working: '处理中',
  reviewing: '合规复核中',
  rejected: '需退回修改',
  revising: '修订中',
  done: '已完成',
  error: '处理异常',
}

export const CANVAS_ACTION_LABELS = {
  reading: '查阅中',
  editing: '正在修订',
  reviewing: '合规复核中',
  diff_ready: '新版可对比',
  idle: '已就绪',
}

export const CHALLENGE_OUTCOME_LABELS = {
  rejected: '质检退回',
  rewrite_requested: '要求修订',
  verified: '复核通过',
  resolved: '问题已闭环',
}

const SUBAGENT_NODE_STATUS_LABELS = {
  running: '进行中',
  done: '已完成',
  error: '异常',
}

// Unicode-escaped internal jargon patterns so customer UI bundles never carry literal restricted terms.
const RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeSubagentEdgeText(raw, options = {}) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim()) return ''
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '')
  text = text.replace(/<thought>[\s\S]*?<\/thought>/gi, '')
  text = text.replace(/[A-Za-z]:[/\\][^\s)\]>，。；！？"']+/g, '')
  text = text.replace(
    /(?:^|(?<=[\s(（"'“《]))\/(?:Users|home|tmp|var|etc|app|root|brain)\/[^\s)\]>，。；！？"']+/gi,
    '',
  )
  text = text.replace(RESTRICTED_JARGON_RE, '')
  return sanitizeCustomerText(text, options)
}

function sanitizeSubagentToolChip(raw) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw).trim()
  if (!text) return ''
  text = text.replace(/`/g, '')
  text = text.replace(/<[^>]*>/g, '')
  text = text.replace(/file:\/\/\/[^\s]+/gi, '')
  text = text.replace(/[A-Za-z]:[/\\][^\s]+/g, '')
  text = text.replace(/\/(?:Users|home|tmp|var|etc|app|root|brain)\/[^\s]+/gi, '')
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(RESTRICTED_JARGON_RE, '')
  text = text.replace(/\s+/g, ' ').trim()
  if (!text || text.length > 64) return ''
  return text
}

const DELIVERABLE_ENUM_LABELS = {
  primary: '主交付文件',
  primary_deliverable: '主交付文件',
  qa_report: '质量核验报告',
  supporting: '配套附件',
  supporting_artifact: '配套附件',
  reference_template: '参考模板',
}

// Domain-agnostic fallback labels for generic role IDs when `definition` is unavailable.
const GENERIC_ROLE_FALLBACKS = {
  delivery_lead: '交付负责人',
  tech_writer: '主笔专员',
  bid_analyst: '需求分析专员',
  compliance_qa: '质量核验专员',
}

function buildRoleLabelMap(options = {}) {
  const map = new Map(Object.entries(GENERIC_ROLE_FALLBACKS))
  const def = options.definition || state.definition
  const configured = Array.isArray(def?.agentProfile?.specialists)
    ? def.agentProfile.specialists
    : []
  for (const spec of configured) {
    if (spec?.id && spec?.label) {
      map.set(spec.id, spec.label)
    }
  }
  if (options.roleMap instanceof Map) {
    for (const [k, v] of options.roleMap.entries()) {
      if (k && v) map.set(k, v)
    }
  } else if (options.roleMap && typeof options.roleMap === 'object') {
    for (const [k, v] of Object.entries(options.roleMap)) {
      if (k && v) map.set(k, v)
    }
  }
  return map
}

function extractCleanPathBasename(rawPath, stripMdExt = true) {
  const trimmed = String(rawPath || '').replace(/[，。、；：！？,.;:!?"']+$/g, '')
  let decoded = trimmed
  try {
    decoded = decodeURIComponent(trimmed)
  } catch {
    decoded = trimmed
  }
  const parts = decoded.split(/[/\\]+/).filter(Boolean)
  const last = parts[parts.length - 1] || ''
  if (
    !last ||
    last === '.' ||
    last === '..' ||
    /^(?:working|specialists|inputs|deliverables|AgentTeam|AgentTeam-Worktrees|tmp|var|app|projects)$/i.test(
      last,
    ) ||
    /^(?:fil|ann|prj)_[a-zA-Z0-9_-]+$/i.test(last)
  ) {
    return '相关文稿'
  }
  return stripMdExt ? last.replace(/\.(?:md|markdown)$/i, '') : last
}

export function sanitizeCustomerText(raw, options = {}) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim()) return ''

  const fileMap = options.fileMap instanceof Map ? options.fileMap : null
  const stripMdExt = options.stripMdExt !== false
  const roleMap = buildRoleLabelMap(options)

  // Preserve safe Markdown link href targets (`/api/container/v1/...` and `https?://...`)
  // so internal IDs inside clickable Agent download URLs (`fil_...`, `prj_...`) stay intact
  // while visible link labels and prose are still strictly sanitized.
  const preservedLinkUrls = []
  text = text.replace(
    /\]\(((?:\/api\/container\/v1\/|https?:\/\/)[^\s)]+)\)/g,
    (_m, url) => {
      const idx = preservedLinkUrls.push(url) - 1
      return `](@@ARLINK${idx}@@)`
    },
  )

  // Strip internal Safety-net prompt leaks
  text = text.replace(
    /Safety-net[^:\n：]*[:：]?\s*(?:customer requested revisions\/analysis on existing project artifacts\s*[—–-]\s*)?/gi,
    '',
  )

  // Strip internal Wave / MCP dispatch log boilerplate
  text = text.replace(/Wave\s+[a-zA-Z0-9_-]+\s+specialists\s+completed\.?[ \t]*/gi, '')
  text = text.replace(/Merge outputs from[ \t]+working\/specialists\/[^\n.;。；]*[.;。；]?[ \t]*/gi, '')
  text = text.replace(/publish via[ \t]+container_[a-z_]+[^\n.;。；]*[.;。；]?[ \t]*/gi, '')
  text = text.replace(/\bWave[ \t]+[a-zA-Z0-9_-]+\b/gi, '')

  // Replace file:/// URLs and local AgentTeam host paths with clean basename (without .md) or generic label
  text = text.replace(/file:\/\/\/[^\s)\]>，。；！？"']+/gi, (m) =>
    extractCleanPathBasename(m, stripMdExt),
  )
  text = text.replace(/[A-Za-z]:[/\\]AgentTeam[^\s)\]>，。；！？"']*/gi, (m) =>
    extractCleanPathBasename(m, stripMdExt),
  )

  // Strip internal sandbox/workspace subpaths & versioned path prefixes (preserving standalone v1.0!)
  text = text.replace(/working\/specialists\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*/gi, '')
  text = text.replace(
    /(?:^|(?<=[\s(（"'“《]))(?:working|deliverables|inputs)\/(?:v\d+(?:\.\d+)*\/)?(?=[^\s])/gi,
    '',
  )
  text = text.replace(/(?:^|(?<=[\s(（"'“《]))v\d+(?:\.\d+)*\/(?=[^\s/])/gi, '')

  // Strip MCP tool names
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')

  // Replace raw internal file IDs (`fil_...`) and strip internal annotation IDs (`ann_...`)
  text = text.replace(/\bfil_[a-zA-Z0-9-]+\b/g, (id) => {
    const mapped = fileMap?.get(id)
    if (mapped) {
      return stripMdExt ? mapped.replace(/\.(?:md|markdown)$/i, '') : mapped
    }
    return '当前文档'
  })
  text = text.replace(/[ \t]*\bann_[a-zA-Z0-9_-]+\b/g, '')

  // Strip parenthesized backticked role/tool slugs first (e.g. `协作专员 (`tech_writer`)`)
  text = text.replace(/[ \t]*[（(][ \t]*`[a-z][a-z0-9_]*`[ \t]*[）)]/g, '')

  // Map known deliverable enums (optionally backticked)
  for (const [enumKey, label] of Object.entries(DELIVERABLE_ENUM_LABELS)) {
    const re = new RegExp(`\`?\\b${enumKey}\\b\`?`, 'g')
    text = text.replace(re, label)
  }

  // Map known role slugs (optionally backticked) via dynamic definition / fallback
  for (const [roleId, label] of roleMap.entries()) {
    const escaped = roleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`\`?\\b${escaped}\\b\`?`, 'g')
    text = text.replace(re, label)
  }

  // Strip any remaining standalone backticked snake_case slugs
  text = text.replace(/`[a-z][a-z0-9_]*`/g, '')

  // Strip raw .md / .markdown extensions in prose titles/filenames when requested
  if (stripMdExt) {
    text = text.replace(/([\u4e00-\u9fffA-Za-z0-9_-]+)\.(?:md|markdown)(?![\w.])/gi, '$1')
  }

  // Strip contradictory free-trial phrases when container is PAYG
  const effectiveDef = options.definition || state.definition
  if (effectiveDef && isPaygContainer(effectiveDef)) {
    text = text.replace(/[（(][ \t]*(?:当前)?内测(?:体验)?期免费(?:[ \t]*¥0)?[ \t]*[)）]/g, '')
    text = text.replace(/(?:当前)?内测(?:体验)?期免费(?:[ \t]*¥0)?/g, '')
  }

  // Clean up empty parentheses and normalize horizontal whitespace ONLY (never collapse newlines!)
  text = text.replace(/[（(][ \t]*[)）]/g, '')
  text = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const m = line.match(/^([ \t]*)(.*)$/)
      const indent = m ? m[1] : ''
      let body = m ? m[2] : line
      body = body.replace(/[ \t]{2,}/g, ' ')
      body = body.replace(/[ \t]+([，。、；：！？,.;:!?])/g, '$1')
      body = body.replace(/[ \t]+$/g, '')
      return `${indent}${body}`
    })
    .join('\n')
  text = text.replace(/\n{3,}/g, '\n\n').trim()

  if (preservedLinkUrls.length > 0) {
    text = text.replace(/@@ARLINK(\d+)@@/g, (_m, idxStr) => preservedLinkUrls[Number(idxStr)] ?? '')
  }

  return text
}

export function formatElapsedCompact(startedAtIso, nowMs = Date.now()) {
  if (!startedAtIso) return '已耗时 0 秒'
  const startMs = Date.parse(startedAtIso)
  if (!Number.isFinite(startMs)) return '已耗时 0 秒'
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  if (diffSec < 60) return `已耗时 ${diffSec} 秒`
  const m = Math.floor(diffSec / 60)
  const s = diffSec % 60
  return s === 0 ? `已耗时 ${m} 分` : `已耗时 ${m} 分 ${s} 秒`
}

function resolveCalmTone(rawTone, state, canChallenge) {
  if (state === 'rejected') return 'reject'
  if (rawTone === 'reject' || canChallenge) return 'twilight'
  return rawTone || 'neutral'
}

// A bridge frame describes a step in the conversation, not a specialist assignment.
const inlineTasks = new Set(['cli_thought', 'cli_action', 'tool_activity'])

function isTeamRun(studioStatus) {
  return studioStatus?.state === 'running' && !inlineTasks.has(studioStatus.taskType)
}

export function resolveSpecialistDirectory(definition, studioStatus, events = []) {
  const configured = Array.isArray(definition?.agentProfile?.specialists)
    ? definition.agentProfile.specialists
    : []
  const byId = new Map()

  for (const spec of configured) {
    if (!spec?.id) continue
    byId.set(spec.id, {
      id: spec.id,
      role: spec.id,
      label: spec.label || spec.shortRole || spec.id,
      shortRole: spec.shortRole || spec.label || spec.id,
      description: spec.description || '',
      tone: resolveCalmTone(spec.tone || 'neutral', 'idle', spec.canChallenge),
      baseTone: spec.tone || 'neutral',
      canChallenge: Boolean(spec.canChallenge),
    })
  }

  const ensureEntry = (role, fallbackLabel) => {
    if (!role) return null
    if (byId.has(role)) {
      const existing = byId.get(role)
      if (!existing.label && fallbackLabel) existing.label = fallbackLabel
      return existing
    }
    const created = {
      id: role,
      role,
      label: fallbackLabel || '协作专员',
      shortRole: fallbackLabel || '协作专员',
      description: '',
      tone: 'neutral',
      baseTone: 'neutral',
      canChallenge: false,
    }
    byId.set(role, created)
    return created
  }

  if (Array.isArray(studioStatus?.specialists)) {
    for (const s of studioStatus.specialists) {
      ensureEntry(s?.role, s?.label)
    }
  }

  for (const evt of events || []) {
    const p = evt?.payload
    if (!p) continue
    if (inlineTasks.has(p.kind === 'team_activity' ? p.taskType : p.kind)) continue
    if (evt.actor?.agentRole) {
      ensureEntry(evt.actor.agentRole, evt.actor.agentLabel)
    }
    if (p.kind === 'team_activity' || p.kind === 'canvas_activity' || p.kind === 'file_updated') {
      ensureEntry(p.agentRole, p.agentLabel)
    } else if (p.kind === 'agent_handoff') {
      ensureEntry(p.fromRole, p.fromLabel)
      ensureEntry(p.toRole, p.toLabel)
    } else if (p.kind === 'agent_challenge') {
      ensureEntry(p.challengerRole, p.challengerLabel)
      ensureEntry(p.targetRole, p.targetLabel)
    }
  }

  return byId
}

export function deriveTeamState({
  definition = null,
  studioStatus = null,
  events = [],
  awaitingFrontdesk = false,
  coordinatorReceiptState = null,
} = {}) {
  const directory = resolveSpecialistDirectory(definition, studioStatus, events)
  const runtimeByRole = new Map()

  for (const [role, spec] of directory.entries()) {
    runtimeByRole.set(role, {
      ...spec,
      state: 'idle',
      targetFileId: null,
      targetSection: '',
      annotationIds: [],
      summary: '',
      round: null,
      updatedAt: null,
    })
  }

  const telemetryPolicy = selectTeamTelemetryPolicy({ definition })
  const cliStreamTier = telemetryPolicy.tier
  const allowSubagentTree = telemetryPolicy.allowSubagentTree

  const opsFeed = []
  const canvasActivityByAgent = new Map()
  let subagentTree = null
  let latestCustomerTurnSeq = 0
  let latestCustomerTurnAt = null
  let latestSubstantiveAgentSeq = 0
  let latestSubstantiveAgentAt = null
  let latestReceiptEvent = null

  for (const evt of events || []) {
    if (!evt) continue
    const p = evt.payload
    if (!p) continue

    // Free row/doc stagings (`annotation`) are not conversation turns, but a submitted
    // `annotation_batch` is a billable customer turn and must keep the receipt card alive.
    if (evt.actor?.role === 'customer' && p.kind !== 'annotation') {
      latestCustomerTurnSeq = evt.seq
      latestCustomerTurnAt = evt.createdAt
    }

    if (
      evt.actor?.role === 'agent' &&
      (p.kind === 'text' || p.kind === 'card' || p.kind === 'annotation_resolution')
    ) {
      latestSubstantiveAgentSeq = evt.seq
      latestSubstantiveAgentAt = evt.createdAt
    }

    if (p.kind === 'coordinator_receipt') {
      latestReceiptEvent = evt
    } else if (p.kind === 'team_activity') {
      if (inlineTasks.has(p.taskType)) continue
      const entry = runtimeByRole.get(p.agentRole) || {
        id: p.agentRole,
        role: p.agentRole,
        label: p.agentLabel || '协作专员',
        shortRole: p.agentLabel || '协作专员',
        tone: 'neutral',
        baseTone: 'neutral',
        canChallenge: false,
      }
      const nextState = p.status || 'working'
      const cleanSummary = sanitizeCustomerText(p.summary || entry.summary || '', { definition })
      const cleanSection = sanitizeCustomerText(
        p.targetSection || p.targetScope || entry.targetSection || '',
        { definition },
      )
      runtimeByRole.set(p.agentRole, {
        ...entry,
        label: p.agentLabel || entry.label,
        state: nextState,
        tone: resolveCalmTone(entry.baseTone, nextState, entry.canChallenge),
        targetFileId: p.targetFileId || entry.targetFileId || null,
        targetSection: cleanSection,
        annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds : entry.annotationIds || [],
        summary: cleanSummary,
        updatedAt: evt.createdAt,
      })
      if (nextState === 'done' || nextState === 'error') {
        canvasActivityByAgent.delete(p.agentRole)
      }
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'team_activity',
        createdAt: evt.createdAt,
        agentRole: p.agentRole,
        agentLabel: p.agentLabel || entry.label,
        tone: resolveCalmTone(entry.baseTone, nextState, entry.canChallenge),
        status: nextState,
        targetFileId: p.targetFileId || null,
        targetSection: cleanSection,
        annotationIds: p.annotationIds || [],
        summary: cleanSummary,
      })
    } else if (p.kind === 'agent_handoff') {
      const fromSpec = directory.get(p.fromRole)
      const toSpec = directory.get(p.toRole)
      const cleanSection = sanitizeCustomerText(p.targetSection || '', { definition })
      const cleanReason = sanitizeCustomerText(p.reason || '', { definition })
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'agent_handoff',
        createdAt: evt.createdAt,
        fromRole: p.fromRole,
        fromLabel: p.fromLabel || fromSpec?.label || p.fromRole,
        toRole: p.toRole,
        toLabel: p.toLabel || toSpec?.label || p.toRole,
        targetSection: cleanSection,
        targetFileId: Array.isArray(p.artifactIds) && p.artifactIds.length > 0 ? p.artifactIds[0] : null,
        reason: cleanReason,
      })
    } else if (p.kind === 'agent_challenge') {
      const challengerSpec = directory.get(p.challengerRole)
      const targetSpec = directory.get(p.targetRole)
      const targetEntry = runtimeByRole.get(p.targetRole)
      const cleanIssue = sanitizeCustomerText(p.issueSummary || '', { definition })
      const cleanRewrite = sanitizeCustomerText(p.rewriteInstruction || '', { definition })
      const cleanSection = sanitizeCustomerText(p.targetSection || '', { definition })
      if (targetEntry) {
        const nextState =
          p.outcome === 'rejected' || p.outcome === 'rewrite_requested'
            ? 'revising'
            : p.outcome === 'verified' || p.outcome === 'resolved'
              ? 'done'
              : targetEntry.state
        runtimeByRole.set(p.targetRole, {
          ...targetEntry,
          state: nextState,
          tone: resolveCalmTone(targetEntry.baseTone, nextState, targetEntry.canChallenge),
          targetFileId: p.targetFileId || targetEntry.targetFileId || null,
          targetSection: cleanSection || targetEntry.targetSection || '',
          summary: cleanRewrite || cleanIssue || targetEntry.summary,
          round: p.round || targetEntry.round,
          updatedAt: evt.createdAt,
        })
      }
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'agent_challenge',
        createdAt: evt.createdAt,
        challengerRole: p.challengerRole,
        challengerLabel: p.challengerLabel || challengerSpec?.label || p.challengerRole,
        targetRole: p.targetRole,
        targetLabel: p.targetLabel || targetSpec?.label || p.targetRole,
        outcome: p.outcome,
        severity: p.severity || 'major',
        round: p.round || 1,
        targetFileId: p.targetFileId || null,
        targetSection: cleanSection,
        issueSummary: cleanIssue,
        rewriteInstruction: cleanRewrite,
      })
    } else if (p.kind === 'canvas_activity') {
      const spec = directory.get(p.agentRole)
      const cleanFilename = sanitizeCustomerText(p.filename || '', { definition })
      const cleanSection = sanitizeCustomerText(p.sectionTitle || '', { definition })
      const cleanSummary = sanitizeCustomerText(p.summary || '', { definition })
      const item = {
        agentRole: p.agentRole,
        agentLabel: p.agentLabel || spec?.label || p.agentRole,
        tone: resolveCalmTone(spec?.baseTone, p.action === 'reviewing' ? 'reviewing' : 'working', spec?.canChallenge),
        action: p.action,
        targetKind: p.targetKind || 'file',
        targetId: p.targetId || null,
        filename: cleanFilename,
        sectionTitle: cleanSection,
        annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds : [],
        summary: cleanSummary,
        updatedAt: evt.createdAt,
      }
      if (p.action === 'idle') {
        canvasActivityByAgent.delete(p.agentRole)
      } else {
        canvasActivityByAgent.set(p.agentRole, item)
      }
      const rt = runtimeByRole.get(p.agentRole)
      if (rt) {
        runtimeByRole.set(p.agentRole, {
          ...rt,
          targetFileId: p.targetId || rt.targetFileId || null,
          targetSection: cleanSection || rt.targetSection || '',
          updatedAt: evt.createdAt,
        })
      }
      if (p.action !== 'idle') {
        opsFeed.push({
          id: evt.id || `seq_${evt.seq}`,
          seq: evt.seq,
          kind: 'canvas_activity',
          createdAt: evt.createdAt,
          ...item,
        })
      }
    } else if (p.kind === 'file_updated') {
      const spec = p.agentRole ? directory.get(p.agentRole) : null
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'file_updated',
        createdAt: evt.createdAt,
        fileId: p.fileId,
        filename: sanitizeCustomerText(p.filename || ''),
        area: p.area || 'deliverables',
        version: p.version || '',
        previousFileId: p.previousFileId || null,
        previousVersion: p.previousVersion || '',
        agentRole: p.agentRole || null,
        agentLabel: p.agentLabel || spec?.label || '',
        summary: sanitizeCustomerText(p.summary || ''),
      })
    } else if (p.kind === 'subagent_tree' && allowSubagentTree) {
      const rawNodes = Array.isArray(p.nodes) ? p.nodes : []
      subagentTree = {
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        createdAt: evt.createdAt || null,
        rootConversationId: String(p.rootConversationId || ''),
        tier: p.tier || cliStreamTier,
        totalNodes: Number.isFinite(Number(p.totalNodes))
          ? Math.max(0, Number(p.totalNodes))
          : rawNodes.length,
        truncated: Boolean(p.truncated),
        summary: sanitizeSubagentEdgeText(p.summary || '', { definition }),
        nodes: rawNodes.map((node) => {
          const cleanRole =
            sanitizeSubagentEdgeText(node?.role || '', { definition }) || '协作节点'
          const cleanModel = node?.model
            ? sanitizeSubagentEdgeText(node.model, { definition })
            : ''
          const status =
            node?.status === 'done' || node?.status === 'error' ? node.status : 'running'
          const rawTools = Array.isArray(node?.toolNames) ? node.toolNames : []
          return {
            conversationId: String(node?.conversationId || ''),
            parentConversationId: node?.parentConversationId
              ? String(node.parentConversationId)
              : null,
            role: cleanRole,
            typeName: node?.typeName
              ? sanitizeSubagentEdgeText(node.typeName, { definition })
              : '',
            model: cleanModel,
            depth: Math.max(0, Math.min(Number(node?.depth || 0) || 0, 16)),
            status,
            stepCount: Math.max(0, Number(node?.stepCount || 0) || 0),
            inputTokens: Math.max(0, Number(node?.inputTokens || 0) || 0),
            cacheReadTokens: Math.max(0, Number(node?.cacheReadTokens || 0) || 0),
            outputTokens: Math.max(0, Number(node?.outputTokens || 0) || 0),
            toolNames: rawTools.map((t) => sanitizeSubagentToolChip(t)).filter(Boolean).slice(0, 12),
          }
        }),
      }
    }
  }

  // Authoritative overlay from studioStatus.specialists (structured server status)
  if (Array.isArray(studioStatus?.specialists)) {
    for (const s of studioStatus.specialists) {
      if (!s?.role) continue
      const base = runtimeByRole.get(s.role) || {
        id: s.role,
        role: s.role,
        label: s.label || '协作专员',
        shortRole: s.label || '协作专员',
        tone: 'neutral',
        baseTone: 'neutral',
        canChallenge: false,
      }
      const nextState = s.state || base.state || 'idle'
      const nextTone = resolveCalmTone(base.baseTone, nextState, base.canChallenge)
      const cleanSection = sanitizeCustomerText(s.targetSection ?? base.targetSection ?? '', {
        definition,
      })
      const cleanSummary = sanitizeCustomerText(s.summary ?? base.summary ?? '', { definition })
      runtimeByRole.set(s.role, {
        ...base,
        label: s.label || base.label,
        state: nextState,
        tone: nextTone,
        targetFileId: s.targetFileId ?? base.targetFileId ?? null,
        targetSection: cleanSection,
        annotationIds: Array.isArray(s.annotationIds) ? s.annotationIds : base.annotationIds || [],
        summary: cleanSummary,
        round: s.round ?? base.round ?? null,
        updatedAt: s.updatedAt || base.updatedAt || null,
      })

      if (nextState === 'idle' || nextState === 'done' || nextState === 'error') {
        canvasActivityByAgent.delete(s.role)
      } else if (
        s.targetFileId &&
        (nextState === 'working' || nextState === 'reviewing' || nextState === 'revising')
      ) {
        if (!canvasActivityByAgent.has(s.role)) {
          canvasActivityByAgent.set(s.role, {
            agentRole: s.role,
            agentLabel: s.label || base.label,
            tone: nextTone,
            action: nextState === 'reviewing' ? 'reviewing' : 'editing',
            targetKind: 'file',
            targetId: s.targetFileId,
            filename: '',
            sectionTitle: cleanSection,
            annotationIds: Array.isArray(s.annotationIds) ? s.annotationIds : [],
            summary: cleanSummary,
            updatedAt: s.updatedAt || null,
          })
        }
      }
    }
  }

  if (studioStatus?.state === 'idle') {
    canvasActivityByAgent.clear()
  }

  const specialists = Array.from(runtimeByRole.values())
  const activeSpecialists = specialists.filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )

  // L1 Ephemeral Turn Status:
  // MUST return null whenever latestSubstantiveAgentSeq >= latestCustomerTurnSeq
  // (unless explicitly awaitingFrontdesk === true with no reply after it, i.e. an active in-flight send).
  const hasUnansweredCustomerTurn =
    latestCustomerTurnSeq > 0 && latestCustomerTurnSeq > latestSubstantiveAgentSeq
  const hasReplyCoveringTurn =
    latestSubstantiveAgentSeq > 0 && latestSubstantiveAgentSeq >= latestCustomerTurnSeq
  const receiptStartedAfterLastReply =
    Boolean(coordinatorReceiptState?.startedAt) &&
    (!latestSubstantiveAgentAt ||
      Date.parse(coordinatorReceiptState.startedAt) > Date.parse(latestSubstantiveAgentAt))
  const awaitingWithoutReply =
    Boolean(awaitingFrontdesk) &&
    (!hasReplyCoveringTurn || Boolean(coordinatorReceiptState?.inFlight) || receiptStartedAfterLastReply)

  const showReceiptCard = hasUnansweredCustomerTurn || awaitingWithoutReply

  const receiptEventIsFresh =
    latestReceiptEvent &&
    latestReceiptEvent.seq > latestSubstantiveAgentSeq &&
    (!latestReceiptEvent.payload?.replyToSeq ||
      latestReceiptEvent.payload.replyToSeq >= latestCustomerTurnSeq)

  const liveStage = showReceiptCard
    ? coordinatorReceiptState?.stage ||
      (receiptEventIsFresh ? latestReceiptEvent.payload.stage : null) ||
      studioStatus?.coordinatorStage ||
      'received'
    : null

  const coordinatorLabel = telemetryPolicy.coordinatorLabel
  const coordinatorReceipt =
    showReceiptCard && liveStage
      ? {
          stage: liveStage,
          coordinatorLabel,
          summary: sanitizeCustomerText(
            coordinatorReceiptState?.summary ||
              (receiptEventIsFresh ? latestReceiptEvent.payload.summary : '') ||
              '',
          ),
          specialistCount:
            coordinatorReceiptState?.specialistCount ??
            (receiptEventIsFresh ? latestReceiptEvent.payload.specialistCount : undefined) ??
            activeSpecialists.length,
          startedAt:
            coordinatorReceiptState?.startedAt ||
            latestCustomerTurnAt ||
            (receiptEventIsFresh ? latestReceiptEvent.createdAt : null) ||
            new Date().toISOString(),
          activeSpecialists,
        }
      : null

  const isRunning = isTeamRun(studioStatus) || activeSpecialists.length > 0
  const hasHistory =
    opsFeed.length > 0 ||
    specialists.some((s) => s.state === 'done') ||
    Boolean(subagentTree && subagentTree.nodes.length > 0)
  const teamworkPhase = isRunning ? 'active' : hasHistory ? 'completed' : 'idle'

  return {
    coordinatorLabel,
    specialists,
    activeSpecialists,
    coordinatorReceipt,
    opsFeed,
    subagentTree,
    canvasActivities: Array.from(canvasActivityByAgent.values()),
    teamworkPhase,
  }
}

function buildL1StatusCopy(receipt) {
  const label = receipt.coordinatorLabel || '专属顾问'
  const activeCount = Array.isArray(receipt.activeSpecialists)
    ? receipt.activeSpecialists.length
    : Number(receipt.specialistCount || 0)

  switch (receipt.stage) {
    case 'replying':
      return `${label}正在整理回复…`
    case 'dispatching':
      return activeCount > 0
        ? `正在协调 ${activeCount} 位专才处理…`
        : '正在为您协调处理…'
    case 'triaging':
      return `${label}正在查看需求…`
    case 'received':
    default:
      return `${label}正在查看…`
  }
}

export function renderCoordinatorReceiptCard({ receipt, onJumpToFile } = {}) {
  if (!receipt) return null
  const el = document.createElement('div')
  el.id = 'coordinator-receipt-card'
  el.className = 'coordinator-receipt-card l1-inline-status'
  el.setAttribute('role', 'status')
  el.setAttribute('aria-live', 'polite')
  el.dataset.stage = receipt.stage || 'received'
  if (receipt.startedAt) {
    el.dataset.startedAt = receipt.startedAt
  }

  const dot = document.createElement('span')
  dot.className = 'l1-status-dot crc-pulse-dot'
  dot.setAttribute('aria-hidden', 'true')

  const text = document.createElement('span')
  text.className = 'l1-status-text'
  const statusLine = buildL1StatusCopy(receipt)
  const cleanSummary = sanitizeCustomerText(receipt.summary || '')
  text.textContent =
    cleanSummary && cleanSummary !== statusLine && cleanSummary.length <= 40
      ? `${statusLine} · ${cleanSummary}`
      : statusLine

  el.append(dot, text)

  // Keep optional single inline target link only if a specialist has a clickable file
  const leadWithFile = Array.isArray(receipt.activeSpecialists)
    ? receipt.activeSpecialists.find((sp) => sp?.targetFileId)
    : null
  if (leadWithFile && typeof onJumpToFile === 'function') {
    const link = document.createElement('button')
    link.type = 'button'
    link.className = 'l1-status-jump'
    link.textContent = '查看文稿'
    link.addEventListener('click', () => onJumpToFile(leadWithFile.targetFileId, leadWithFile))
    el.appendChild(link)
  }

  return el
}

function buildActiveSummaryText(specialists = [], studioStatus = null, opsFeed = []) {
  const active = specialists.filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )
  const count = active.length
  const priorityOrder = { rejected: 0, revising: 1, working: 2, reviewing: 3, queued: 4 }
  const sorted = [...active].sort(
    (a, b) => (priorityOrder[a.state] ?? 9) - (priorityOrder[b.state] ?? 9),
  )
  const lead = sorted[0] || null
  const challengeCount = Array.isArray(opsFeed)
    ? opsFeed.filter((item) => item?.kind === 'agent_challenge').length
    : 0

  let detail = ''
  if (lead) {
    const cleanSection = sanitizeCustomerText(lead.targetSection || '')
    const actionVerb = lead.state === 'reviewing' ? '复核' : '修订'
    const actionText = cleanSection
      ? `${lead.label}${actionVerb}${cleanSection}`
      : `${lead.label}${SPECIALIST_STATE_LABELS[lead.state] || '处理中'}`
    detail = sanitizeCustomerText(actionText)
  } else if (studioStatus?.summary) {
    detail = sanitizeCustomerText(studioStatus.summary)
  }

  const parts = [count > 0 ? `${count} 位专才协同中` : '协作团队处理中']
  if (detail) parts.push(detail)
  if (challengeCount > 0) parts.push(`复核 ${challengeCount} 次`)

  let text = parts.join(' · ')
  if (text.length > 34) {
    text = `${text.slice(0, 33).trimEnd()}…`
  }

  return {
    lead,
    text,
  }
}

function formatCompletedDuration(opsFeed = [], studioStatus = null, specialists = []) {
  const times = []
  for (const item of opsFeed || []) {
    const ms = Date.parse(item?.createdAt)
    if (Number.isFinite(ms)) times.push(ms)
  }
  const waveStart = Date.parse(studioStatus?.activeWave?.startedAt)
  if (Number.isFinite(waveStart)) times.push(waveStart)
  const waveEnd = Date.parse(studioStatus?.activeWave?.completedAt)
  if (Number.isFinite(waveEnd)) times.push(waveEnd)
  if (times.length < 2) {
    for (const sp of specialists || []) {
      const ms = Date.parse(sp?.updatedAt)
      if (Number.isFinite(ms)) times.push(ms)
    }
  }
  if (times.length < 2) return ''
  const minMs = Math.min(...times)
  const maxMs = Math.max(...times)
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs) return ''
  const diffSec = Math.floor((maxMs - minMs) / 1000)
  if (diffSec < 60) return `用时 ${Math.max(1, diffSec)} 秒`
  return `用时 ${Math.max(1, Math.round(diffSec / 60))} 分`
}

export function renderLiveTeamBar(
  barEl,
  {
    specialists = [],
    studioStatus = null,
    opsFeed = [],
    subagentTree = null,
    sseStatus = 'idle',
    opsCount = 0,
    opsExpanded = false,
    onToggleOps,
    onJumpToFile,
  } = {},
) {
  if (!barEl) return { shouldHide: true }
  barEl.textContent = ''
  barEl.classList.remove('is-active', 'is-completed', 'is-reconnecting')

  const activeSpecialists = (specialists || []).filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )
  const doneSpecialists = (specialists || []).filter((s) => s.state === 'done')
  const isActive = isTeamRun(studioStatus) || activeSpecialists.length > 0
  const effectiveOpsCount = Number(opsCount || opsFeed?.length || 0)
  const hasSubagentTree = Boolean(
    subagentTree && Array.isArray(subagentTree.nodes) && subagentTree.nodes.length > 0,
  )
  const hasHistory = effectiveOpsCount > 0 || doneSpecialists.length > 0 || hasSubagentTree
  const showSseBadge = sseStatus === 'reconnecting'

  // Idle with no teamwork history -> completely hidden (0px height, zero idle grid!)
  if (!isActive && !hasHistory && !showSseBadge) {
    barEl.classList.add('hidden')
    barEl.dataset.l2State = 'hidden'
    return { shouldHide: true }
  }

  barEl.classList.remove('hidden')

  const inner = document.createElement('div')
  inner.className = 'live-team-bar-inner l2-summary-bar'

  const main = document.createElement('div')
  main.className = 'l2-summary-main'

  if (isActive) {
    barEl.classList.add('is-active')
    barEl.dataset.l2State = 'active'

    const icon = document.createElement('span')
    icon.className = 'l2-summary-spark'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = '✦'

    const { lead, text } = buildActiveSummaryText(specialists, studioStatus, opsFeed)
    const isClickable = Boolean(lead?.targetFileId && typeof onJumpToFile === 'function')
    const summaryNode = document.createElement(isClickable ? 'button' : 'span')
    summaryNode.className = `l2-summary-text${isClickable ? ' is-clickable' : ''}`
    if (isClickable) {
      summaryNode.type = 'button'
      summaryNode.title = `定位到「${lead.label}」正在处理的文档`
      summaryNode.addEventListener('click', () => onJumpToFile(lead.targetFileId, lead))
    }
    summaryNode.textContent = text
    main.append(icon, summaryNode)
  } else if (hasHistory) {
    barEl.classList.add('is-completed')
    barEl.dataset.l2State = 'completed'

    const icon = document.createElement('span')
    icon.className = 'l2-summary-check'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = '✓'

    const summaryNode = document.createElement('span')
    summaryNode.className = 'l2-summary-text'
    const durationText = formatCompletedDuration(opsFeed, studioStatus, specialists)
    summaryNode.textContent = durationText ? `已完成协同处理 · ${durationText}` : '已完成协同处理'
    main.appendChild(icon)
    main.appendChild(summaryNode)
  } else {
    barEl.classList.add('is-reconnecting')
    barEl.dataset.l2State = 'reconnecting'
  }

  inner.appendChild(main)

  const rightControls = document.createElement('div')
  rightControls.className = 'live-team-controls l2-summary-controls'

  if (showSseBadge) {
    const ssePill = document.createElement('span')
    ssePill.className = 'sse-reconnect-pill'
    ssePill.textContent = '实时通道重连中…'
    rightControls.appendChild(ssePill)
  }

  const toggleBadgeCount = effectiveOpsCount > 0 ? effectiveOpsCount : hasSubagentTree ? subagentTree.nodes.length : 0
  if (toggleBadgeCount > 0 && typeof onToggleOps === 'function') {
    const opsBtn = document.createElement('button')
    opsBtn.type = 'button'
    opsBtn.id = 'btn-toggle-live-ops'
    opsBtn.className = `live-ops-toggle-btn${opsExpanded ? ' is-expanded' : ''}`
    opsBtn.setAttribute('aria-expanded', String(Boolean(opsExpanded)))
    if (opsExpanded) {
      opsBtn.textContent = `收起轨迹 (${toggleBadgeCount}) ▾`
    } else if (isActive) {
      opsBtn.textContent = `协同轨迹 (${toggleBadgeCount}) ▸`
    } else {
      opsBtn.textContent = `查看轨迹 (${toggleBadgeCount}) ▸`
    }
    opsBtn.addEventListener('click', () => onToggleOps())
    rightControls.appendChild(opsBtn)
  }

  if (rightControls.childNodes.length > 0) {
    inner.appendChild(rightControls)
  }

  barEl.appendChild(inner)
  return { shouldHide: false }
}

function renderSubagentTreeSection(subagentTree) {
  if (!subagentTree || !Array.isArray(subagentTree.nodes) || subagentTree.nodes.length === 0) {
    return null
  }
  const section = document.createElement('div')
  section.className = 'team-subagent-tree'

  const head = document.createElement('div')
  head.className = 'team-subagent-tree-head'

  const title = document.createElement('span')
  title.className = 'team-subagent-tree-title'
  title.textContent = '子协作链路'

  const meta = document.createElement('span')
  meta.className = 'team-subagent-tree-meta mono'
  const totalCount = Number(subagentTree.totalNodes || subagentTree.nodes.length)
  meta.textContent = subagentTree.truncated ? `${totalCount} 节点 · 已精简` : `${totalCount} 节点`

  head.append(title, meta)
  section.appendChild(head)

  if (subagentTree.summary) {
    const summaryEl = document.createElement('div')
    summaryEl.className = 'team-subagent-tree-summary'
    summaryEl.textContent = subagentTree.summary
    section.appendChild(summaryEl)
  }

  const list = document.createElement('div')
  list.className = 'team-subagent-tree-list'

  for (const node of subagentTree.nodes) {
    const clampedDepth = Math.max(0, Math.min(Number(node?.depth || 0) || 0, 4))
    const row = document.createElement('div')
    row.className = `team-subagent-tree-node status-${node.status || 'running'}`
    row.dataset.depth = String(clampedDepth)
    if (clampedDepth > 0) {
      row.style.marginLeft = `${clampedDepth * 14}px`
    }

    const rowHead = document.createElement('div')
    rowHead.className = 'team-subagent-tree-node-head'

    const roleEl = document.createElement('span')
    roleEl.className = 'team-subagent-role'
    roleEl.textContent = node.role || '协作节点'
    rowHead.appendChild(roleEl)

    const statusEl = document.createElement('span')
    statusEl.className = `team-subagent-status status-${node.status || 'running'}`
    statusEl.textContent = SUBAGENT_NODE_STATUS_LABELS[node.status] || '进行中'
    rowHead.appendChild(statusEl)

    if (node.model) {
      const modelEl = document.createElement('span')
      modelEl.className = 'team-subagent-model mono'
      modelEl.textContent = node.model
      rowHead.appendChild(modelEl)
    }

    const totalTokens =
      Number(node.inputTokens || 0) +
      Number(node.cacheReadTokens || 0) +
      Number(node.outputTokens || 0)
    if (totalTokens > 0 || Number(node.stepCount || 0) > 0) {
      const tokEl = document.createElement('span')
      tokEl.className = 'team-subagent-tokens mono'
      tokEl.textContent =
        totalTokens > 0
          ? `${formatCompactTokens(totalTokens)} tokens`
          : `${Number(node.stepCount || 0)} 步`
      rowHead.appendChild(tokEl)
    }

    row.appendChild(rowHead)

    if (Array.isArray(node.toolNames) && node.toolNames.length > 0) {
      const toolsEl = document.createElement('div')
      toolsEl.className = 'team-subagent-tools'
      for (const toolName of node.toolNames) {
        const chip = document.createElement('span')
        chip.className = 'team-subagent-tool-chip mono'
        chip.textContent = toolName
        toolsEl.appendChild(chip)
      }
      row.appendChild(toolsEl)
    }

    list.appendChild(row)
  }

  section.appendChild(list)
  return section
}

export function renderLiveOpsFeed(
  feedEl,
  {
    opsFeed = [],
    subagentTree = null,
    expanded = false,
    onToggleExpand,
    onJumpToFile,
  } = {},
) {
  if (!feedEl) return
  feedEl.textContent = ''

  const hasOps = Array.isArray(opsFeed) && opsFeed.length > 0
  const hasTree = Boolean(
    subagentTree && Array.isArray(subagentTree.nodes) && subagentTree.nodes.length > 0,
  )

  // Single Source of Truth: L2 summary lives in `#live-team-bar`;
  // `#live-ops-feed` only renders the bounded trace list when explicitly expanded.
  if ((!hasOps && !hasTree) || !expanded) {
    feedEl.classList.add('hidden')
    feedEl.classList.remove('is-expanded')
    return
  }

  feedEl.classList.remove('hidden')
  feedEl.classList.add('is-expanded')

  const drawerHead = document.createElement('div')
  drawerHead.className = 'live-ops-drawer-head'
  const heading = document.createElement('span')
  heading.className = 'live-ops-drawer-title'
  const headerCount = hasOps ? opsFeed.length : subagentTree.nodes.length
  heading.textContent = `协同轨迹 (${headerCount})`
  drawerHead.appendChild(heading)

  if (typeof onToggleExpand === 'function') {
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'live-ops-close-btn'
    closeBtn.textContent = '收起'
    closeBtn.addEventListener('click', () => onToggleExpand())
    drawerHead.appendChild(closeBtn)
  }
  feedEl.appendChild(drawerHead)

  if (hasTree) {
    const treeEl = renderSubagentTreeSection(subagentTree)
    if (treeEl) {
      feedEl.appendChild(treeEl)
    }
  }

  if (!hasOps) {
    return
  }

  const list = document.createElement('div')
  list.className = 'live-ops-list'
  const ordered = [...opsFeed].reverse()
  for (const item of ordered) {
    const row = document.createElement('div')
    const calmOutcome =
      item.outcome === 'rejected'
        ? ' outcome-rejected'
        : item.outcome
          ? ` outcome-${item.outcome}`
          : ''
    row.className = `live-ops-item kind-${item.kind}${calmOutcome}`
    row.dataset.opsSeq = String(item.seq || '')

    const head = document.createElement('div')
    head.className = 'live-ops-item-head'

    const tag = document.createElement('span')
    tag.className = `live-ops-kind-tag kind-${item.kind}${calmOutcome}`
    if (item.kind === 'agent_challenge') {
      tag.textContent = `${CHALLENGE_OUTCOME_LABELS[item.outcome] || '合规复核'} · 第${item.round || 1}轮`
    } else if (item.kind === 'agent_handoff') {
      tag.textContent = '协作交接'
    } else if (item.kind === 'canvas_activity') {
      tag.textContent = CANVAS_ACTION_LABELS[item.action] || '画布联动'
    } else if (item.kind === 'file_updated') {
      tag.textContent = item.version ? `版本更新 · ${item.version}` : '文档更新'
    } else {
      tag.textContent = SPECIALIST_STATE_LABELS[item.status] || '协作动态'
    }

    const actors = document.createElement('span')
    actors.className = 'live-ops-actors'
    if (item.kind === 'agent_challenge') {
      actors.textContent = `${item.challengerLabel} → ${item.targetLabel}`
    } else if (item.kind === 'agent_handoff') {
      actors.textContent = `${item.fromLabel} → ${item.toLabel}`
    } else {
      actors.textContent = item.agentLabel || '协作团队'
    }

    const time = document.createElement('span')
    time.className = 'live-ops-time mono'
    time.textContent = formatTime(item.createdAt)

    head.append(tag, actors, time)
    row.appendChild(head)

    const cleanTarget = sanitizeCustomerText(
      [item.filename, item.targetSection || item.sectionTitle].filter(Boolean).join(' · '),
    )
    if (cleanTarget) {
      const targetLine = document.createElement('div')
      targetLine.className = 'live-ops-target'
      targetLine.textContent = cleanTarget
      row.appendChild(targetLine)
    }

    const rawBodyText =
      item.kind === 'agent_challenge'
        ? item.issueSummary
        : item.kind === 'agent_handoff'
          ? item.reason
          : item.summary
    const bodyText = sanitizeCustomerText(rawBodyText)
    if (bodyText) {
      const body = document.createElement('div')
      body.className = 'live-ops-body'
      body.textContent = bodyText
      row.appendChild(body)
    }

    if (item.kind === 'agent_challenge' && item.rewriteInstruction) {
      const cleanRewrite = sanitizeCustomerText(item.rewriteInstruction)
      if (cleanRewrite) {
        const rewrite = document.createElement('div')
        rewrite.className = 'live-ops-rewrite'
        rewrite.textContent = `修改建议：${cleanRewrite}`
        row.appendChild(rewrite)
      }
    }

    const jumpTargetId = item.targetFileId || item.targetId || item.fileId
    if (jumpTargetId && typeof onJumpToFile === 'function') {
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'live-ops-jump-btn'
      jumpBtn.textContent =
        item.kind === 'file_updated' && item.previousFileId ? '查看新版对比' : '定位到原文'
      jumpBtn.addEventListener('click', () =>
        onJumpToFile(jumpTargetId, item, {
          diff: item.kind === 'file_updated' && Boolean(item.previousFileId),
        }),
      )
      row.appendChild(jumpBtn)
    }

    list.appendChild(row)
  }

  feedEl.appendChild(list)
}

registerCommerceAdapters({
  deriveTeamState,
  renderCoordinatorReceiptCard,
  renderLiveTeamBar,
  renderLiveOpsFeed,
})

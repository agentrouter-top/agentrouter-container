// Domain-agnostic constants, labels, and compact formatting helpers for team-ops surfaces.
import { INTERNAL_TELEMETRY_TASK_TYPES } from '../../kit/elements/cli-activity/sanitize-and-format.js'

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

export const SUBAGENT_NODE_STATUS_LABELS = {
  running: '进行中',
  done: '已完成',
  error: '异常',
}

// Unicode-escaped internal jargon patterns so customer UI bundles never carry literal restricted terms.
export const RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g

// Defense-in-depth normalization for legacy harsh internal role codenames stored in historical DB events.
export const LEGACY_ROLE_CODENAME_RULES = [
  [/红队拆台破坏官|红队破坏官|拆台破坏官/g, '质量复核专员'],
  [/蓝队文档修改官|蓝队修改官/g, '文档精修专员'],
  [/`?\bred_team_saboteur\b`?/gi, '质量复核专员'],
  [/`?\bblue_team_fixer\b`?/gi, '文档精修专员'],
]

export const DELIVERABLE_ENUM_LABELS = {
  primary: '主交付文件',
  primary_deliverable: '主交付文件',
  qa_report: '质量核验报告',
  supporting: '配套附件',
  supporting_artifact: '配套附件',
  reference_template: '参考模板',
}

// Domain-agnostic fallback labels for generic role IDs when `definition` is unavailable.
export const GENERIC_ROLE_FALLBACKS = {
  delivery_lead: '交付负责人',
  tech_writer: '主笔专员',
  bid_analyst: '需求分析专员',
  compliance_qa: '质量核验专员',
}

// A bridge frame describes a step in the conversation, not a specialist assignment.
export const INLINE_TASK_KINDS = INTERNAL_TELEMETRY_TASK_TYPES

export function isTeamRun(studioStatus) {
  return studioStatus?.state === 'running' && !INLINE_TASK_KINDS.has(studioStatus.taskType)
}

export function resolveCalmTone(rawTone, specialistState, canChallenge) {
  if (specialistState === 'rejected') return 'reject'
  if (rawTone === 'reject' || canChallenge) return 'twilight'
  return rawTone || 'neutral'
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

// Text sanitization, legacy internal codename normalization, and roster/thread/post normalizers.

import { sanitizeActivityText } from '../elements/cli-activity-stream.js'
import {
  GENERIC_ROLE_LABELS,
  MAX_SUMMARY_CHARS,
  TEAM_BOARD_TAG_META,
  truncateChars,
} from './constants-and-labels.js'

const LEGACY_ROLE_CODENAME_REPLACEMENTS = [
  [/红队拆台破坏官/g, '质量复核专员'],
  [/红队破坏官/g, '质量复核专员'],
  [/拆台破坏官/g, '质量复核专员'],
  [/蓝队文档修改官/g, '文档精修专员'],
  [/\bred[_-]team[_-]saboteur\b/gi, '质量复核专员'],
  [/\bblue[_-]team[_-]fixer\b/gi, '文档精修专员'],
]

export function normalizeLegacyRoleCodenames(text) {
  let out = String(text || '')
  if (!out) return ''
  for (const [pattern, replacement] of LEGACY_ROLE_CODENAME_REPLACEMENTS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function sanitizeTeamBoardText(raw, maxChars = MAX_SUMMARY_CHARS) {
  const cleaned = sanitizeActivityText(raw)
  if (!cleaned) return ''
  const normalized = normalizeLegacyRoleCodenames(cleaned)
  return truncateChars(normalized, maxChars)
}

export function buildSpecialistLabelMap(definition) {
  const map = new Map(Object.entries(GENERIC_ROLE_LABELS))
  const list = Array.isArray(definition?.agentProfile?.specialists)
    ? definition.agentProfile.specialists
    : []
  for (const spec of list) {
    if (spec?.id && spec?.label) {
      map.set(
        String(spec.id).toLowerCase(),
        normalizeLegacyRoleCodenames(String(spec.label)),
      )
    }
  }
  return map
}

export function resolveFriendlyLabel(name, explicitLabel, labelMap) {
  if (explicitLabel && String(explicitLabel).trim()) {
    return sanitizeTeamBoardText(explicitLabel, 28) || '协作专员'
  }
  const clean = String(name || '')
    .replace(/^@+/, '')
    .trim()
  if (!clean) return '协作专员'
  const mapped = labelMap.get(clean.toLowerCase())
  if (mapped) return mapped
  return sanitizeTeamBoardText(clean, 28) || '协作专员'
}

export function normalizeRosterState(rawState) {
  const s = String(rawState || '').toLowerCase()
  if (s === 'working' || s === 'running' || s === 'reviewing' || s === 'revising' || s === 'active') {
    return 'working'
  }
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'error' || s === 'failed' || s === 'rejected') return 'error'
  if (s === 'stopped' || s === 'offline') return 'stopped'
  return 'waiting'
}

export function normalizeTag(rawTag) {
  const t = String(rawTag || '').toLowerCase()
  if (t in TEAM_BOARD_TAG_META) return t
  return 'update'
}

export function normalizeRosterList(rawList, labelMap) {
  if (!Array.isArray(rawList)) return []
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name || item.role || item.id || '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (key === 'monitor' || seen.has(key)) continue
    seen.add(key)
    out.push({
      name,
      label: resolveFriendlyLabel(name, item.label, labelMap),
      state: normalizeRosterState(item.state || item.status),
      role: sanitizeTeamBoardText(item.role || item.label || name, 32) || '协作专员',
    })
  }
  return out
}

export function normalizeThreadsList(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const title = sanitizeTeamBoardText(item.title || item.label || '', 60)
    if (!title) continue
    const rawProgress = Number(item.progress)
    const progress = Number.isFinite(rawProgress)
      ? Math.max(0, Math.min(100, Math.round(rawProgress)))
      : 0
    out.push({
      id: String(item.id || `thread_${i + 1}`),
      title,
      progress,
      completedTasks: Number.isFinite(Number(item.completedTasks))
        ? Math.max(0, Number(item.completedTasks))
        : undefined,
      totalTasks: Number.isFinite(Number(item.totalTasks))
        ? Math.max(0, Number(item.totalTasks))
        : undefined,
    })
  }
  return out
}

export function parseMentionsFromTargetSection(targetSection) {
  if (!targetSection || typeof targetSection !== 'string') return []
  const out = []
  const seen = new Set()
  const re = /@([^\s@，,。；;：:]+)/g
  let m
  while ((m = re.exec(targetSection)) !== null) {
    const val = sanitizeTeamBoardText(m[1], 28)
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push(val)
  }
  return out
}

export function normalizeDirectBoardPost(rawPost, envelope, labelMap) {
  if (!rawPost || typeof rawPost !== 'object') return null
  const fromAgent = String(rawPost.fromAgent || rawPost.agent || 'agent').trim()
  const fromLabel = resolveFriendlyLabel(fromAgent, rawPost.fromLabel, labelMap)
  const rawToAgents = Array.isArray(rawPost.toAgents) ? rawPost.toAgents : []
  const rawToLabels = Array.isArray(rawPost.toLabels) ? rawPost.toLabels : []
  const toAgents = rawToAgents.map((a) => String(a || '').trim()).filter(Boolean)
  const toLabels =
    rawToLabels.length > 0
      ? rawToLabels.map((l, idx) => resolveFriendlyLabel(toAgents[idx] || l, l, labelMap))
      : toAgents.map((a) => resolveFriendlyLabel(a, null, labelMap))
  const tag = normalizeTag(rawPost.tag)
  const summary = sanitizeTeamBoardText(rawPost.summary, MAX_SUMMARY_CHARS)
  if (!summary) return null

  const seq = Number.isFinite(Number(rawPost.seq))
    ? Number(rawPost.seq)
    : Number.isFinite(Number(envelope?.seq))
      ? Number(envelope.seq)
      : 0
  const id = String(
    rawPost.id ||
      envelope?.id ||
      `post_${envelope?.swarmId || 'board'}_${seq || Date.now()}`,
  )
  return {
    id,
    seq,
    fromAgent,
    fromLabel,
    toAgents,
    toLabels,
    tag,
    summary,
    timestamp: String(rawPost.timestamp || envelope?.createdAt || ''),
    rosterSnapshot: normalizeRosterList(rawPost.rosterSnapshot, labelMap),
    threadsSnapshot: normalizeThreadsList(rawPost.threadsSnapshot),
  }
}

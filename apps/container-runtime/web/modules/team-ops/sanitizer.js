// Customer-safe text, HTML escaping, subagent edge sanitization, and legacy codename scrubbing.

import { PROTOCOL_JSON_RE } from '../../kit/elements/cli-activity/sanitize-and-format.js'
import { isPaygContainer, state } from '../state.js'
import {
  DELIVERABLE_ENUM_LABELS,
  GENERIC_ROLE_FALLBACKS,
  LEGACY_ROLE_CODENAME_RULES,
  RESTRICTED_JARGON_RE,
} from './constants.js'

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function normalizeLegacyRoleCodenames(raw) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text) return ''
  for (const [pattern, replacement] of LEGACY_ROLE_CODENAME_RULES) {
    text = text.replace(pattern, replacement)
  }
  return text
}

export function sanitizeSpecialistLabel(raw, fallback = '') {
  if (raw === null || raw === undefined) return fallback
  let text = normalizeLegacyRoleCodenames(String(raw))
  text = text.replace(RESTRICTED_JARGON_RE, '')
  text = text.replace(/\s+/g, ' ').trim()
  return text || fallback
}

export function sanitizeSubagentEdgeText(raw, options = {}) {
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
  text = normalizeLegacyRoleCodenames(text)
  return sanitizeCustomerText(text, options)
}

export function sanitizeSubagentToolChip(raw) {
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
  text = normalizeLegacyRoleCodenames(text)
  text = text.replace(/\s+/g, ' ').trim()
  if (!text || text.length > 64) return ''
  return text
}

function buildRoleLabelMap(options = {}) {
  const map = new Map(Object.entries(GENERIC_ROLE_FALLBACKS))
  const def = options.definition || state.definition
  const configured = Array.isArray(def?.agentProfile?.specialists)
    ? def.agentProfile.specialists
    : []
  for (const spec of configured) {
    if (spec?.id && spec?.label) {
      map.set(spec.id, sanitizeSpecialistLabel(spec.label, spec.label))
    }
  }
  if (options.roleMap instanceof Map) {
    for (const [k, v] of options.roleMap.entries()) {
      if (k && v) map.set(k, sanitizeSpecialistLabel(v, v))
    }
  } else if (options.roleMap && typeof options.roleMap === 'object') {
    for (const [k, v] of Object.entries(options.roleMap)) {
      if (k && v) map.set(k, sanitizeSpecialistLabel(v, v))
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
  if (!text.trim() || PROTOCOL_JSON_RE.test(text)) return ''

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

  // Strip internal workspace subpaths & versioned path prefixes (preserving standalone v1.0!)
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

  // Scrub legacy harsh internal role codenames defense-in-depth on historical DB events
  text = normalizeLegacyRoleCodenames(text)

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

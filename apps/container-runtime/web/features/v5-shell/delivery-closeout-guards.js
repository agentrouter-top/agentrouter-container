// Pure latest-official primary deliverable selector & `#181`-aligned pre-export
// placeholder resolver for XuZhang V5 Delivery Close-Out Sheet.
// Zero raw HTML sinks, zero blocking walls — feeds soft `showPreExportGuardDialog`.

import { getEffectiveUpdatedMs } from './tree-taxonomy.js'

// Aligned with #181 `DEFAULT_PLACEHOLDER_RE` in `@agentrouter-top/container-protocol`.
export const CLOSEOUT_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|\[(?:TBD|TODO|FIXME)\]|【(?:TBD|TODO|FIXME)】|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|\[(?:待(?:替换|确认|补充|完善|核实|填写?|定|提供|明确|更新|核定|录入)|请(?:填写?|补充|替换|确认)|此处(?:填写?|补充))[^\]\r\n]{0,80}\](?!\()|【(?:待(?:替换|确认|补充|完善|核实|填写?|定|提供|明确|更新|核定|录入)|请(?:填写?|补充|替换|确认)|此处(?:填写?|补充))[^】\r\n]{0,80}】|(?<![A-Za-z0-9_])(?:[Xx]{4}年[Xx]{1,2}月(?:[Xx]{1,2}[日号])?|[Xx]{4}-[Xx]{2}-[Xx]{2})|(?<![A-Za-z0-9_])[Xx]{2,4}\s*(?:万元|亿元|人民币元|元|%|个?工作日|自然日|个月|年|月|日|号|天|小时|分钟|人|名|台|套|个|项|家|座|辆|条|次|份|页|(?:GB|TB|MB|Mbps|Gbps)(?![A-Za-z0-9_])|公司|集团|单位|部门|省|市|区|县|银行|医院|学校|园区|项目|系统|平台))/g

function primaryExtRank(file) {
  const name = String(file?.filename || file?.path || '').trim().toLowerCase()
  if (/\.docx$/i.test(name)) return 0
  if (/\.(?:md|markdown)$/i.test(name)) return 1
  if (/\.pdf$/i.test(name)) return 2
  return 3
}

export function selectPrimaryDeliverable(deliverableFiles = [], latestState = null) {
  const latestPool = Array.isArray(latestState?.latestFiles) && latestState.latestFiles.length > 0
    ? latestState.latestFiles.filter(Boolean)
    : []
  const pool = latestPool.length > 0
    ? latestPool
    : (Array.isArray(deliverableFiles) ? deliverableFiles.filter(Boolean) : [])
  if (pool.length === 0) return null

  return [...pool].sort((a, b) => {
    const rankDiff = primaryExtRank(a) - primaryExtRank(b)
    if (rankDiff !== 0) return rankDiff
    return getEffectiveUpdatedMs(b) - getEffectiveUpdatedMs(a)
  })[0] || null
}

export function countUnresolvedPlaceholdersInText(text) {
  const raw = String(text || '')
  if (!raw) return 0
  const normalized = raw.replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n')
  const re = new RegExp(CLOSEOUT_PLACEHOLDER_RE.source, CLOSEOUT_PLACEHOLDER_RE.flags)

  let count = 0
  let fenceChar = ''
  let fenceLen = 0

  for (const line of normalized.split('\n')) {
    const trimmed = line.trimStart()
    if (!fenceChar) {
      const open = trimmed.match(/^(`{3,}|~{3,})/)
      if (open?.[1]) {
        fenceChar = open[1][0]
        fenceLen = open[1].length
        continue
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`)
      if (closeRe.test(trimmed)) {
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }

    re.lastIndex = 0
    for (const _m of line.matchAll(re)) count += 1
  }
  return count
}

function normalizePathKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').trim().toLowerCase()
}

function countPlaceholderFindingsForFile(file, governanceSnapshot) {
  const findings = governanceSnapshot?.lastCiRun?.findings
  if (!Array.isArray(findings) || findings.length === 0 || !file) return 0
  const fileId = String(file.id || '').trim()
  const normPath = normalizePathKey(file.path)
  const normAreaPath = file.area && normPath ? `${String(file.area).toLowerCase()}/${normPath}` : ''
  const normName = normalizePathKey(file.filename)

  let count = 0
  for (const f of findings) {
    if (!f || f.ruleId !== 'no_placeholder_tokens') continue
    if (fileId && f.fileId && String(f.fileId) === fileId) { count += 1; continue }
    const fPath = normalizePathKey(f.file)
    if (!fPath) continue
    if (
      (normAreaPath && fPath === normAreaPath) ||
      (normPath && fPath === normPath) ||
      (normName && (fPath.endsWith(`/${normName}`) || fPath === normName))
    ) {
      count += 1
    }
  }
  return count
}

function countBundleCardPlaceholdersForFile(file, events) {
  if (!file || !Array.isArray(events) || events.length === 0) return 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const payload = events[i]?.payload
    if (payload?.kind !== 'card' || payload.cardType !== 'deliverable_bundle') continue
    const cardFiles = Array.isArray(payload.files) ? payload.files : []
    const match = cardFiles.find(
      (cf) =>
        (cf?.fileId && cf.fileId === file.id) ||
        (cf?.id && cf.id === file.id) ||
        (cf?.filename && file.filename && cf.filename === file.filename),
    )
    if (!match) continue
    const direct = Number(match.placeholderCount ?? (cardFiles.length === 1 ? payload.placeholderCount : 0))
    if (Number.isFinite(direct) && direct > 0) return Math.floor(direct)
  }
  return 0
}

export function resolveCloseoutFilePlaceholderCount(
  file,
  { events = [], governanceSnapshot = null } = {},
) {
  if (!file) return 0
  const directMeta = Number(file.placeholderCount)
  const directArr = Array.isArray(file.unresolvedPlaceholders) ? file.unresolvedPlaceholders.length : 0
  const inlineTextCount = countUnresolvedPlaceholdersInText(file.markdown || file.content || '')
  const cardCount = countBundleCardPlaceholdersForFile(file, events)
  const ciCount = countPlaceholderFindingsForFile(file, governanceSnapshot)
  return Math.max(
    Number.isFinite(directMeta) && directMeta > 0 ? Math.floor(directMeta) : 0,
    directArr,
    inlineTextCount,
    cardCount,
    ciCount,
  )
}

export function resolveMasterDocPlaceholderCount(previewMasterDoc, governanceSnapshot = null) {
  if (!previewMasterDoc?.available) return 0
  const mdCount = countUnresolvedPlaceholdersInText(previewMasterDoc.markdown || '')
  const unresolvedRefs = Array.isArray(previewMasterDoc.unresolvedRefs) ? previewMasterDoc.unresolvedRefs : []
  const refCount = unresolvedRefs.filter((r) => {
    const s = String(r || '')
    return s.startsWith('placeholder:') || s.startsWith('fact.')
  }).length
  const findings = governanceSnapshot?.lastCiRun?.findings
  const ciCount = !previewMasterDoc.markdown && Array.isArray(findings)
    ? findings.filter((f) => f && f.ruleId === 'no_placeholder_tokens').length
    : 0
  return Math.max(mdCount, refCount, ciCount)
}

export function invokeGuardedDocxAction({ count, filename, guardFn, onProceed }) {
  if (count > 0 && typeof guardFn === 'function') {
    guardFn({ placeholderCount: count, filename, onConfirm: onProceed })
    return
  }
  onProceed()
}

export function triggerDocxHrefDownload(href, filename, { doc, win } = {}) {
  if (!href) return
  if (doc?.createElement && doc?.body?.appendChild) {
    const a = doc.createElement('a')
    a.setAttribute('href', href)
    a.setAttribute('download', filename || 'deliverable.docx')
    a.setAttribute('rel', 'noopener noreferrer')
    doc.body.appendChild(a)
    a.click?.()
    a.remove?.()
    return
  }
  win?.open?.(href, '_blank', 'noopener,noreferrer')
}

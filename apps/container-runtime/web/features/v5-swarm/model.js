// XuZhang V5 Hybrid Swarm Board — Pure Headless Model, Live Hydration & Safe Tokenizer.
// Zero DOM dependencies, zero hardcoded demo data, zero XSS sinks.

import { sanitizeActivityText } from '../../kit/elements/cli-activity-stream.js'

export const DEFAULT_VISIBLE_POSTS = 10
export const ZOOMED_VISIBLE_POSTS = 24
const MAX_POSTS_BUFFER = 200
const MAX_PREVIEW_CHARS = 160
const MAX_DETAIL_CHARS = 1200

export const VALID_ROSTER_STATUSES = new Set(['working', 'waiting', 'done', 'error', 'stopped'])
export const VALID_POST_TAGS = new Set(['', 'done', 'pass', 'stall', 'handoff', 'challenge', 'fix'])

function truncateChars(text, maxChars) {
  const chars = Array.from(String(text || ''))
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(4, maxChars - 1)).join('').trimEnd()}…`
}

export function sanitizeSwarmText(raw, maxChars = MAX_DETAIL_CHARS) {
  const cleaned = sanitizeActivityText(raw)
  if (!cleaned) return ''
  return maxChars > 0 ? truncateChars(cleaned, maxChars) : cleaned
}

export function formatShortTime(isoOrStr) {
  if (!isoOrStr) return ''
  const raw = String(isoOrStr).trim()
  if (/^\d{2}:\d{2}$/.test(raw)) return raw
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatFullTimestamp(isoOrStr) {
  if (!isoOrStr) return ''
  const raw = String(isoOrStr).trim()
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return sanitizeSwarmText(raw, 40)
  const d = new Date(ms)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const mon = months[d.getMonth()] || ''
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${mon} ${day} ${hh}:${mm}:${ss}`
}

export function formatRelativeAgo(isoOrStr, nowMs = Date.now()) {
  if (!isoOrStr) return ''
  const raw = String(isoOrStr).trim()
  if (!raw) return ''
  if (/^(?:刚刚|\d+[smhd]\s*ago|\d+\s*[秒分时天]前)$/i.test(raw)) return raw
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return sanitizeSwarmText(raw, 24)
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000))
  if (diffSec < 10) return '刚刚'
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d ago`
}

function normalizeRosterStatus(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'working' || s === 'running' || s === 'active' || s === 'reviewing' || s === 'revising') {
    return 'working'
  }
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'error' || s === 'failed' || s === 'rejected') return 'error'
  if (s === 'stopped' || s === 'offline' || s === 'killed') return 'stopped'
  return 'waiting'
}

function normalizePostTag(rawTag, textSample = '') {
  const t = String(rawTag || '').trim().toLowerCase()
  if (t === 'verified') return 'pass'
  if (VALID_POST_TAGS.has(t) && t !== '') return t
  const sample = String(textSample || '')
  if (/\*\*PASS\*\*/i.test(sample)) return 'pass'
  if (/\[stall\]/i.test(sample)) return 'stall'
  if (/\[done\]|✓\s*done/i.test(sample)) return 'done'
  return ''
}

function normalizeDocJump(rawJump, projectFiles = []) {
  if (!rawJump || typeof rawJump !== 'object') return null
  const rawPath = sanitizeSwarmText(rawJump.path || '', 260)
  const rawBasename = sanitizeSwarmText(
    rawJump.basename || (rawPath ? rawPath.split('/').pop() : ''),
    160,
  )
  const rawFileId = rawJump.fileId ? sanitizeSwarmText(rawJump.fileId, 128) : null
  const section = rawJump.section ? sanitizeSwarmText(rawJump.section, 120) : null
  const page = Number.isFinite(Number(rawJump.page)) && Number(rawJump.page) > 0
    ? Math.floor(Number(rawJump.page))
    : null
  const highlight = rawJump.highlight ? sanitizeSwarmText(rawJump.highlight, 200) : null

  const matchedFile = findMatchingProjectFile({ fileId: rawFileId, path: rawPath, basename: rawBasename }, projectFiles)
  const resolvedBasename = rawBasename || matchedFile?.filename || null
  const resolvedPath = rawPath || matchedFile?.path || resolvedBasename || null
  const resolvedFileId = rawFileId || matchedFile?.id || null

  const explicitView = ['brief', 'doc', 'swarm', 'personal'].includes(String(rawJump.view || ''))
    ? String(rawJump.view)
    : null
  const inferredView =
    explicitView ||
    (resolvedBasename && /^readme\.md$/i.test(resolvedBasename) ? 'brief' : 'doc')

  if (!resolvedFileId && !resolvedPath && !resolvedBasename && !section && !page) {
    return null
  }

  return {
    view: inferredView,
    ...(resolvedFileId ? { fileId: resolvedFileId } : {}),
    ...(resolvedPath ? { path: resolvedPath } : {}),
    ...(resolvedBasename ? { basename: resolvedBasename } : {}),
    ...(section ? { section } : {}),
    ...(page ? { page } : {}),
    ...(highlight ? { highlight } : {}),
  }
}

export function findMatchingProjectFile({ fileId, path, basename } = {}, projectFiles = []) {
  const list = Array.isArray(projectFiles) ? projectFiles : []
  if (list.length === 0) return null
  if (fileId) {
    const byId = list.find((f) => f && f.id === fileId)
    if (byId) return byId
  }
  const normPath = String(path || '').trim().toLowerCase()
  if (normPath) {
    const byPath = list.find((f) => f && String(f.path || '').trim().toLowerCase() === normPath)
    if (byPath) return byPath
  }
  const normBase = String(basename || '').trim().toLowerCase()
  if (normBase) {
    const byName = list.find((f) => {
      if (!f) return false
      const fname = String(f.filename || '').trim().toLowerCase()
      const fpathBase = String(f.path || '').split('/').pop()?.trim().toLowerCase() || ''
      return fname === normBase || fpathBase === normBase
    })
    if (byName) return byName
  }
  return null
}

function normalizeStreamItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = sanitizeSwarmText(raw.name || raw.title || raw.label || '', 56)
  if (!name) return null
  const rawTotal = Number(raw.total ?? raw.totalTasks)
  const rawDone = Number(raw.done ?? raw.completedTasks)
  const rawPct = Number(raw.progress)

  let done = 0
  let total = 0
  let percent = 0

  if (Number.isFinite(rawTotal) && rawTotal > 0) {
    total = Math.max(1, Math.round(rawTotal))
    done = Number.isFinite(rawDone) ? Math.max(0, Math.min(total, Math.round(rawDone))) : 0
    percent = Math.round((done / total) * 100)
  } else if (Number.isFinite(rawPct)) {
    percent = Math.max(0, Math.min(100, Math.round(rawPct)))
    total = 100
    done = percent
  } else {
    return { name, done: 0, total: 0, percent: 0, isDone: false, hasCounts: false }
  }

  const isDone = total > 0 ? done >= total : percent >= 100
  return {
    name,
    done,
    total,
    percent,
    isDone,
    hasCounts: Number.isFinite(rawTotal) && rawTotal > 0,
  }
}

function normalizeRosterMember(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null
  const name = sanitizeSwarmText(raw.name || raw.role || raw.id || '', 48)
  if (!name) return null
  const status = normalizeRosterStatus(raw.status || raw.state)
  const model = sanitizeSwarmText(raw.model || '', 48)
  const rawAgo = raw.lastPostAgo || raw.ago || raw.updatedAt || ''
  const lastPostAgo = rawAgo ? formatRelativeAgo(rawAgo, nowMs) : ''
  return {
    name,
    model: model || '—',
    status,
    lastPostAgo,
  }
}

function normalizePostItem(raw, fallbackSeq, nowMs, projectFiles) {
  if (!raw || typeof raw !== 'object') return null
  const seq = Number.isFinite(Number(raw.seq)) ? Math.max(0, Math.floor(Number(raw.seq))) : fallbackSeq
  const who = sanitizeSwarmText(raw.who || raw.fromAgent || raw.fromLabel || raw.agent || 'member', 48)
  const detail = sanitizeSwarmText(raw.detail || raw.summary || raw.body || raw.text || '', MAX_DETAIL_CHARS)
  const preview = sanitizeSwarmText(raw.preview || detail, MAX_PREVIEW_CHARS)
  if (!preview && !detail) return null
  const isoSource = raw.fullTime || raw.timestamp || raw.createdAt || ''
  const time = formatShortTime(raw.time || isoSource) || '--:--'
  const fullTime = formatFullTimestamp(isoSource) || time
  const ago = formatRelativeAgo(raw.ago || isoSource, nowMs)
  const tag = normalizePostTag(raw.tag, `${preview} ${detail}`)
  const docJump = normalizeDocJump(raw.docJump, projectFiles)
  return {
    seq,
    time,
    fullTime,
    who,
    ago,
    tag,
    preview: preview || detail,
    detail: detail || preview,
    docJump,
  }
}

/**
 * Pure headless selector uniting `state.swarmBoardState`, `backgroundTasks`, and fallback `teamBoardModel`.
 * Guarantees ZERO fake demo posts — returns `isEmpty: true` when no real Swarm state exists.
 */
export function deriveHybridSwarmModel({
  swarmBoardState = null,
  backgroundTasks = [],
  teamBoardModel = null,
  projectFiles = [],
  projectTitle = '',
  nowMs = Date.now(),
} = {}) {
  const swarmTask = Array.isArray(backgroundTasks)
    ? backgroundTasks.find((t) => t && t.primitive === 'swarm')
    : null
  const primary =
    swarmBoardState && typeof swarmBoardState === 'object'
      ? swarmBoardState
      : swarmTask?.swarm && typeof swarmTask.swarm === 'object'
        ? swarmTask.swarm
        : null

  const fallbackSwarm =
    !primary && teamBoardModel && teamBoardModel.mode === 'swarm' && teamBoardModel.isVisible
      ? teamBoardModel
      : null

  const rawStreams = Array.isArray(primary?.overview?.streams)
    ? primary.overview.streams
    : Array.isArray(fallbackSwarm?.threads)
      ? fallbackSwarm.threads
      : []
  const streams = rawStreams.map(normalizeStreamItem).filter(Boolean)

  const rawRoster = Array.isArray(primary?.roster)
    ? primary.roster
    : Array.isArray(fallbackSwarm?.roster)
      ? fallbackSwarm.roster
      : []
  const rosterSeen = new Set()
  const roster = []
  for (const item of rawRoster) {
    const normalized = normalizeRosterMember(item, nowMs)
    if (!normalized) continue
    const key = normalized.name.toLowerCase()
    if (rosterSeen.has(key)) continue
    rosterSeen.add(key)
    roster.push(normalized)
  }

  const rawFolded = Array.isArray(primary?.completedFolded) ? primary.completedFolded : []
  const foldedSeen = new Set()
  const completedFolded = []
  for (const entry of rawFolded) {
    const clean = sanitizeSwarmText(entry, 48)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (foldedSeen.has(key)) continue
    foldedSeen.add(key)
    completedFolded.push(clean)
  }

  const rawPosts = Array.isArray(primary?.posts)
    ? primary.posts
    : Array.isArray(fallbackSwarm?.posts)
      ? fallbackSwarm.posts
      : []
  const postsBySeq = new Map()
  for (let i = 0; i < rawPosts.length; i += 1) {
    const post = normalizePostItem(rawPosts[i], i + 1, nowMs, projectFiles)
    if (post) postsBySeq.set(post.seq, post)
  }
  const posts = Array.from(postsBySeq.values())
    .sort((a, b) => a.seq - b.seq)
    .slice(-MAX_POSTS_BUFFER)

  // Compute honest milestone counts & completion percentage (or `null` -> '—' when idle/no milestones)
  const rawDone = Number(primary?.overview?.doneMilestones)
  const rawTotal = Number(primary?.overview?.totalMilestones)
  const streamDoneSum = streams.reduce((acc, s) => acc + (s.hasCounts ? s.done : 0), 0)
  const streamTotalSum = streams.reduce((acc, s) => acc + (s.hasCounts ? s.total : 0), 0)

  let doneMilestones = 0
  let totalMilestones = 0
  if (Number.isFinite(rawTotal) && rawTotal > 0) {
    totalMilestones = Math.max(1, Math.round(rawTotal))
    doneMilestones = Number.isFinite(rawDone)
      ? Math.max(0, Math.min(totalMilestones, Math.round(rawDone)))
      : 0
  } else if (streamTotalSum > 0) {
    totalMilestones = streamTotalSum
    doneMilestones = Math.min(streamTotalSum, streamDoneSum)
  }

  let percent = null
  if (totalMilestones > 0) {
    percent = Math.max(0, Math.min(100, Math.round((doneMilestones / totalMilestones) * 100)))
  } else if (streams.length > 0) {
    const avg = streams.reduce((acc, s) => acc + s.percent, 0) / streams.length
    percent = Math.max(0, Math.min(100, Math.round(avg)))
  } else if (
    Number.isFinite(Number(primary?.overview?.percent)) &&
    Number(primary?.overview?.percent) > 0
  ) {
    percent = Math.max(0, Math.min(100, Math.round(Number(primary.overview.percent))))
  }

  const workingCount = roster.filter((m) => m.status === 'working').length
  const waitingCount = roster.filter((m) => m.status === 'waiting').length
  const doneRosterCount = roster.filter((m) => m.status === 'done').length
  const extraFoldedCount = completedFolded.filter((n) => !rosterSeen.has(n.toLowerCase())).length
  const totalMembers = roster.length + extraFoldedCount

  const explicitPostCount = Math.max(
    Number(primary?.postCount || 0) || 0,
    Number(swarmTask?.postCount || 0) || 0,
    posts.length > 0 ? posts[posts.length - 1].seq : 0,
    posts.length,
  )

  const active = Boolean(
    workingCount > 0 ||
      swarmTask?.state === 'running' ||
      fallbackSwarm?.active === true,
  )

  const hasContent = Boolean(
    posts.length > 0 ||
      roster.length > 0 ||
      completedFolded.length > 0 ||
      streams.length > 0 ||
      totalMilestones > 0 ||
      swarmTask,
  )

  const title =
    sanitizeSwarmText(
      primary?.title || swarmTask?.name || fallbackSwarm?.goalTitle || projectTitle || '',
      96,
    ) || '专家团实时协同'

  const latestSeq = posts.length > 0 ? posts[posts.length - 1].seq : 0

  return {
    isEmpty: !hasContent,
    swarmId: String(primary?.swarmId || swarmTask?.taskId || 'swarm_idle'),
    title,
    active,
    percent,
    doneMilestones,
    totalMilestones,
    streams,
    roster,
    completedFolded,
    totalMembers,
    workingCount,
    waitingCount,
    doneRosterCount,
    posts,
    postCount: explicitPostCount,
    latestSeq,
    updatedAt: String(primary?.updatedAt || swarmTask?.updatedAt || ''),
  }
}

/**
 * Filter & slice posts for the Paper-CLI waterfall and resolve the active selected post.
 */
export function selectVisiblePosts(
  model,
  { filterMember = null, selectedSeq = null, follow = true, zoomed = false } = {},
) {
  const allPosts = Array.isArray(model?.posts) ? model.posts : []
  const maxVisible = zoomed ? ZOOMED_VISIBLE_POSTS : DEFAULT_VISIBLE_POSTS
  const needle = filterMember ? String(filterMember).trim().toLowerCase() : ''

  const pool = needle
    ? allPosts.filter((p) => {
        if (!p) return false
        if (String(p.who || '').toLowerCase() === needle) return true
        const hay = `${p.preview || ''} ${p.detail || ''}`.toLowerCase()
        return hay.includes(`@${needle}`)
      })
    : allPosts

  const list = pool.slice(-maxVisible)
  const latestPoolSeq = list.length > 0 ? list[list.length - 1].seq : null

  let resolvedSeq = selectedSeq
  if (follow && latestPoolSeq !== null) {
    resolvedSeq = latestPoolSeq
  } else if (resolvedSeq === null || !list.some((p) => p.seq === resolvedSeq)) {
    resolvedSeq = latestPoolSeq
  }

  const selIdx = list.findIndex((p) => p.seq === resolvedSeq)
  const selectedPost = selIdx >= 0 ? list[selIdx] : list[list.length - 1] || null

  const poolTotal = pool.length
  const totalWindow = needle ? poolTotal : Math.max(poolTotal, Number(model?.postCount || 0) || 0)
  const rowEnd = poolTotal
  const rowStart = list.length > 0 ? Math.max(1, rowEnd - list.length + 1) : 0
  const currentRowNum = selIdx >= 0 ? rowStart + selIdx : rowEnd

  return {
    pool,
    list,
    selectedPost,
    selectedSeq: selectedPost ? selectedPost.seq : null,
    selectedIndex: selIdx,
    rowStart,
    rowEnd,
    currentRowNum,
    poolTotal,
    totalPosts: totalWindow,
    isFiltered: Boolean(needle),
    filterMember: filterMember || null,
  }
}

/**
 * Extract safe, clickable document/section reference tokens from plain post text.
 */
const DOC_EXT_PATTERN =
  'docx|doc|pdf|xlsx|xls|csv|md|markdown|txt|png|jpg|jpeg|webp|pptx|json'
const DOC_REF_RE = new RegExp(
  `([\\w\\u4e00-\\u9fa5.\\-（）()]+\\.(?:${DOC_EXT_PATTERN}))(?:\\s*(§\\s*[\\d.]+|第\\s*\\d+\\s*页|P\\.?\\s*\\d+))?|(§\\s*\\d+(?:\\.\\d+)+)`,
  'gi',
)

const INLINE_TOKEN_RE =
  /(@[A-Za-z0-9_\-\u4e00-\u9fa5]+)|(\*\*PASS\*\*)|(\[done\]|✓\s*done)|(\[stall\]|\[warn\]|\[blocked\])/gi

function parseSuffixLocator(suffix) {
  if (!suffix) return { section: null, page: null }
  const trimmed = String(suffix).trim()
  if (trimmed.startsWith('§')) {
    return { section: trimmed.replace(/\s+/g, ''), page: null }
  }
  const pageMatch = trimmed.match(/(\d+)/)
  return { section: null, page: pageMatch ? Number(pageMatch[1]) : null }
}

export function extractDocReferences(text, { docJump = null, projectFiles = [] } = {}) {
  const input = String(text || '')
  if (!input) return []
  const refs = []
  DOC_REF_RE.lastIndex = 0
  let m
  while ((m = DOC_REF_RE.exec(input)) !== null) {
    const fullMatch = m[0]
    const filename = m[1] || null
    const suffix = m[2] || null
    const standaloneSection = m[3] || null

    if (filename) {
      const { section, page } = parseSuffixLocator(suffix)
      const isReadme = /^readme\.md$/i.test(filename)
      const matchesExplicit =
        docJump &&
        (String(docJump.basename || '').toLowerCase() === filename.toLowerCase() ||
          String(docJump.path || '').toLowerCase().endsWith(filename.toLowerCase()))
      const matchedFile = findMatchingProjectFile({ basename: filename }, projectFiles)
      refs.push({
        start: m.index,
        end: m.index + fullMatch.length,
        label: fullMatch,
        jump: {
          view: isReadme ? 'brief' : matchesExplicit && docJump.view ? docJump.view : 'doc',
          ...(matchesExplicit && docJump.fileId
            ? { fileId: docJump.fileId }
            : matchedFile?.id
              ? { fileId: matchedFile.id }
              : {}),
          path: (matchesExplicit && docJump.path) || matchedFile?.path || filename,
          basename: filename,
          ...(section || (matchesExplicit && docJump.section)
            ? { section: section || docJump.section }
            : {}),
          ...(page || (matchesExplicit && docJump.page) ? { page: page || docJump.page } : {}),
          ...(matchesExplicit && docJump.highlight ? { highlight: docJump.highlight } : {}),
        },
      })
    } else if (standaloneSection) {
      const cleanSection = standaloneSection.replace(/\s+/g, '')
      const matchesExplicit =
        docJump &&
        (!docJump.section ||
          String(docJump.section).replace(/\s+/g, '') === cleanSection)
      refs.push({
        start: m.index,
        end: m.index + fullMatch.length,
        label: fullMatch,
        jump: {
          view: (matchesExplicit && docJump?.view) || 'doc',
          ...(matchesExplicit && docJump?.fileId ? { fileId: docJump.fileId } : {}),
          ...(matchesExplicit && docJump?.path ? { path: docJump.path } : {}),
          ...(matchesExplicit && docJump?.basename ? { basename: docJump.basename } : {}),
          section: cleanSection,
          ...(matchesExplicit && docJump?.page ? { page: docJump.page } : {}),
          ...(matchesExplicit && docJump?.highlight ? { highlight: docJump.highlight } : {}),
        },
      })
    }
  }
  return refs
}

function tokenizeNonLinkSegment(segment) {
  const tokens = []
  if (!segment) return tokens
  INLINE_TOKEN_RE.lastIndex = 0
  let cursor = 0
  let m
  while ((m = INLINE_TOKEN_RE.exec(segment)) !== null) {
    if (m.index > cursor) {
      tokens.push({ type: 'text', text: segment.slice(cursor, m.index) })
    }
    if (m[1]) tokens.push({ type: 'mention', text: m[1] })
    else if (m[2]) tokens.push({ type: 'pass', text: m[2] })
    else if (m[3]) tokens.push({ type: 'done', text: m[3] })
    else if (m[4]) tokens.push({ type: 'warn', text: m[4] })
    cursor = m.index + m[0].length
  }
  if (cursor < segment.length) {
    tokens.push({ type: 'text', text: segment.slice(cursor) })
  }
  return tokens
}

/**
 * Safe structured tokenizer producing typed tokens for DOM rendering (ZERO HTML strings).
 */
export function tokenizeSwarmText(
  text,
  { tag = '', enableDocLinks = false, docJump = null, projectFiles = [] } = {},
) {
  const clean = sanitizeSwarmText(text, enableDocLinks ? MAX_DETAIL_CHARS : MAX_PREVIEW_CHARS)
  const tokens = []

  // Ensure structured tag badges appear cleanly even when the wire summary omitted an inline marker
  if (tag === 'pass' && !/\*\*PASS\*\*/i.test(clean)) {
    tokens.push({ type: 'pass', text: '**PASS**' })
    tokens.push({ type: 'text', text: ' ' })
  } else if (tag === 'done' && !/\[done\]|✓\s*done/i.test(clean)) {
    tokens.push({ type: 'done', text: '[done]' })
    tokens.push({ type: 'text', text: ' ' })
  } else if (tag === 'stall' && !/\[stall\]/i.test(clean)) {
    tokens.push({ type: 'warn', text: '[stall]' })
    tokens.push({ type: 'text', text: ' ' })
  } else if (tag === 'challenge' && !/\[challenge\]/i.test(clean)) {
    tokens.push({ type: 'warn', text: '[challenge]' })
    tokens.push({ type: 'text', text: ' ' })
  } else if (tag === 'fix' && !/\[fix\]/i.test(clean)) {
    tokens.push({ type: 'done', text: '[fix]' })
    tokens.push({ type: 'text', text: ' ' })
  } else if (tag === 'handoff' && !/\[handoff\]/i.test(clean)) {
    tokens.push({ type: 'mention', text: '[handoff]' })
    tokens.push({ type: 'text', text: ' ' })
  }

  if (!enableDocLinks) {
    return [...tokens, ...tokenizeNonLinkSegment(clean)]
  }

  const refs = extractDocReferences(clean, { docJump, projectFiles })
  let cursor = 0
  let matchedExplicitDocJump = false
  for (const ref of refs) {
    if (ref.start < cursor) continue
    if (ref.start > cursor) {
      tokens.push(...tokenizeNonLinkSegment(clean.slice(cursor, ref.start)))
    }
    if (
      docJump &&
      ((docJump.fileId && ref.jump.fileId === docJump.fileId) ||
        (docJump.basename && ref.jump.basename === docJump.basename) ||
        (docJump.section && ref.jump.section === docJump.section))
    ) {
      matchedExplicitDocJump = true
    }
    tokens.push({ type: 'doc_link', text: ref.label, jump: ref.jump })
    cursor = ref.end
  }
  if (cursor < clean.length) {
    tokens.push(...tokenizeNonLinkSegment(clean.slice(cursor)))
  }

  // If the post includes an explicit `docJump` not already represented inline in text, append a clean anchor
  if (docJump && !matchedExplicitDocJump) {
    const labelParts = [
      docJump.basename || docJump.path || null,
      docJump.section || (docJump.page ? `P.${docJump.page}` : null),
    ].filter(Boolean)
    if (labelParts.length > 0) {
      tokens.push({ type: 'text', text: ' · ' })
      tokens.push({ type: 'doc_link', text: `${labelParts.join(' ')} ↗`, jump: docJump })
    }
  }

  return tokens
}

export function buildFilterCycleList(model) {
  const names = []
  const seen = new Set()
  const add = (name) => {
    const clean = String(name || '').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(clean)
  }
  for (const m of model?.roster || []) add(m.name)
  for (const p of model?.posts || []) add(p.who)
  return [null, ...names]
}

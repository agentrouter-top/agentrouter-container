// Unicode-escaped internal jargon patterns so customer UI bundles never carry literal restricted terms.
const RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g

export function sanitizeActivityText(raw) {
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
  text = text.replace(/\bworking\/specialists\/[^\s)\]>，。；！？"']*/gi, '')
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(RESTRICTED_JARGON_RE, '')
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()

  return text
}

const actions = {
  read: ['查阅', '份文件'],
  search: ['搜索', '次'],
  write: ['写入', '份文件'],
  team: ['协作', '项'],
  command: ['执行', '条命令'],
  analyze: ['分析', '项'],
}

export function formatCliDuration(ms) {
  const seconds = Math.floor(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

// Split wire fields before cleaning text. In particular, the first newline separates
// the action caption (already represented by verb + target) from its optional detail.
export function decodeCliActivity(frame, sanitize = sanitizeActivityText) {
  const p = frame?.payload || frame
  const encoded = p?.kind === 'team_activity'
  const kind = encoded ? p.taskType : p?.kind
  if (kind !== 'cli_thought' && kind !== 'cli_action') return null
  const thought = kind === 'cli_thought'
  const turnKey = (encoded ? p.waveId : p.turnKey) || ''
  const id = (encoded ? p.dispatchId : thought ? p.thoughtId : p.actionId) || frame.id || frame.seq
  const stepKey = JSON.stringify([kind, turnKey, id])
  const updatedAt = p.updatedAt || frame.createdAt || p.timestamp || p.startedAt
  const [type, verbField, ms] = String(p.targetScope || '').split('|')
  const duration = encoded ? (thought ? type.replace(/^ms:/, '') : ms) : p.durationMs
  const durationMs = duration !== '' && duration != null && Number.isFinite(Number(duration))
    ? Number(duration) : null
  const startedAt = p.startedAt || (durationMs != null && Number.isFinite(Date.parse(updatedAt))
    ? new Date(Date.parse(updatedAt) - durationMs).toISOString() : updatedAt)
  const base = { kind, turnKey, stepKey, dedupKey: stepKey, startedAt, updatedAt, durationMs }
  const clean = (value) => sanitizeActivityText(sanitize(value || ''))
  if (thought) {
    const summary = clean(encoded ? p.targetSection : p.summary)
    const fullText = clean(encoded ? p.summary : p.fullText) || summary
    return {
      ...base, thoughtId: id, summary: summary || fullText, fullText,
      status: p.status === 'done' ? 'done' : 'thinking',
      label: summary || '正在思考…',
    }
  }
  const rawCategory = encoded ? type : p.category
  const category = Object.hasOwn(actions, rawCategory) ? rawCategory : 'analyze'
  const verb = clean(encoded ? verbField : p.verb) || actions[category][0]
  const target = clean(encoded ? p.targetSection : p.target)
  const detail = clean(encoded ? String(p.summary || '').split('\n').slice(1).join('\n') : p.detail)
  const status = p.status === 'error' || p.status === 'failed' ? 'failed'
    : p.status === 'done' ? 'done' : 'running'
  const stem = verb.replace(/(?:…+|\.{3,})$/, '').trimEnd()
  const separator = stem === verb ? '' : ' · '
  const caption = target && !stem.includes(target) ? stem + separator + target : stem
  return {
    ...base, actionId: id, category, verb, target, detail, status,
    label: status === 'running' ? `正在${caption.replace(/^正在/, '')}…` : `${verb} ${target}`.trim(),
  }
}

export function groupCliActivity(beats) {
  const groups = []
  for (const beat of beats) {
    const previous = groups.at(-1)
    const first = previous?.[0]
    if (beat.kind === 'cli_action' && first?.kind === beat.kind &&
        first.category === beat.category && first.turnKey === beat.turnKey) {
      previous.push(beat)
    } else {
      groups.push([beat])
    }
  }
  return groups
}

export function createCliDisclosure(items, doc) {
  const first = items[0]
  const thought = first.kind === 'cli_thought'
  const failed = items.some((item) => item.status === 'failed')
  const tone = thought ? 'thought' : failed ? 'error' : first.category
  const element = (tag, cls, value) => {
    const node = doc.createElement(tag)
    node.className = cls
    if (value != null) node.textContent = value
    return node
  }
  const row = element('details', `cli-disclosure cli-${tone}`)
  row.dataset.activityKey = first.stepKey
  row.dataset.actionKind = first.kind
  if (first.seq != null) row.dataset.eventSeq = String(first.seq)
  const summary = element('summary', 'cli-caption')
  const dot = element('span', 'cli-dot', thought ? '○' : '● ')
  dot.setAttribute('aria-hidden', 'true')
  const body = element('div', 'cli-detail')
  let title, preview
  if (thought) {
    title = first.status === 'thinking' ? '思考中' : '思考了'
    if (first.durationMs != null) title += ' ' + formatCliDuration(first.durationMs)
    preview = first.summary
    body.textContent = first.fullText
  } else {
    const [verb, unit] = actions[first.category]
    title = items.length === 1 ? first.verb : `${verb} ${items.length} ${unit}`
    if (failed) title += ' · 失败'
    const names = items.slice(-3).map((item) => item.target).filter(Boolean)
    if (items.length > 3) names.unshift(`+${items.length - 3}`)
    preview = names.join(' · ')
    for (const item of items) {
      const line = element('div', 'cli-item' + (item.status === 'failed' ? ' cli-error' : ''))
      const caption = element('span', 'cli-item-label', `${item.verb} ${item.target}`)
      const duration = item.durationMs == null ? '' : item.durationMs < 10000
        ? `${(item.durationMs / 1000).toFixed(1)}s` : formatCliDuration(item.durationMs)
      const state = item.status === 'failed' ? '失败' : item.status === 'running' ? '进行中' : ''
      line.append(caption, element('span', 'cli-duration', [state, duration].filter(Boolean).join(' · ')))
      if (item.detail) line.appendChild(element('div', 'cli-item-detail', item.detail))
      body.appendChild(line)
    }
  }
  summary.append(dot, element('span', 'cli-title', title))
  if (preview) summary.appendChild(element('span', 'cli-preview', `(${preview})`))
  row.append(summary, body)
  return row
}

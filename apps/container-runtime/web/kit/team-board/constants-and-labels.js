// Shared constants, metadata maps, pure DOM builders, and formatting utilities for Team Board Kit.

export const MAX_BOARD_POSTS = 80
export const MAX_ACTIVITY_STEPS = 24
export const MAX_TICKER_PREVIEW_CHARS = 54
export const MAX_SUMMARY_CHARS = 320
export const MAX_INGESTED_EVENTS = 400

export const TEAM_BOARD_TAG_META = Object.freeze({
  handoff: Object.freeze({ label: '交接', tone: 'handoff' }),
  challenge: Object.freeze({ label: '挑刺打回', tone: 'challenge' }),
  fix: Object.freeze({ label: '已修复', tone: 'fix' }),
  verified: Object.freeze({ label: '验收通过', tone: 'verified' }),
  done: Object.freeze({ label: '已完工', tone: 'done' }),
  update: Object.freeze({ label: '进展同步', tone: 'update' }),
})

export const TEAM_BOARD_ROSTER_STATE_META = Object.freeze({
  working: Object.freeze({ label: '干活中', className: 'is-working' }),
  waiting: Object.freeze({ label: '待命', className: 'is-waiting' }),
  done: Object.freeze({ label: '已完工', className: 'is-done' }),
  error: Object.freeze({ label: '需留意', className: 'is-error' }),
  stopped: Object.freeze({ label: '已暂停', className: 'is-stopped' }),
})

export const GENERIC_ROLE_LABELS = Object.freeze({
  coordinator: '项目总控',
  all: '全体专才',
  team: '协作团队',
  analyst: '需求分析专员',
  drafter: '主笔专员',
  writer: '主笔撰稿',
  reviewer: '合规复核官',
  verifier: '质量验收官',
  compliance_qa: '质量核验专员',
  tech_writer: '主笔专员',
  bid_analyst: '需求分析专员',
  delivery_lead: '交付负责人',
  assembler: '交付负责人',
  red_team_saboteur: '质量复核专员',
  'red-team-saboteur': '质量复核专员',
  blue_team_fixer: '文档精修专员',
  'blue-team-fixer': '文档精修专员',
})

export function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

export function makeSvgIcon(pathD, className = 'tb-icon', viewBox = '0 0 20 20') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.65')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

export function truncateChars(text, maxChars) {
  const chars = Array.from(String(text || ''))
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(4, maxChars - 1)).join('').trimEnd()}…`
}

export function formatBoardTime(isoOrStr) {
  if (!isoOrStr) return ''
  const ms = Date.parse(String(isoOrStr))
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

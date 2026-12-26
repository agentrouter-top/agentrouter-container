// S-D 280px Whisper Floating Slash Palette & Layer 1 Frontend Command Isolation.
// Strictly 7 whitelisted commands ONLY (`/swarm`, `/plan`, `/review`, `/brief`, `/compact`,
// `/clear`, `/feedback`). Pure safe DOM construction (`createEl` / `textContent` ONLY).

import { createEl, getDocument } from './dom-svg.js'

export const BLOCKED_SLASH_WHISPER_TEXT =
  '该系统指令由平台统一托管，已安全拦截，不会发送至底层执行器'

export const SLASH_WHITELIST_COMMANDS = Object.freeze([
  Object.freeze({ cmd: '/swarm', id: 'swarm', group: 0, label: '多角色并行协作', serverBound: true, localOnly: false }),
  Object.freeze({ cmd: '/plan', id: 'plan', group: 0, label: '先规划再执行', serverBound: true, localOnly: false }),
  Object.freeze({ cmd: '/review', id: 'review', group: 0, label: '合规与质量复核', serverBound: true, localOnly: false }),
  Object.freeze({ cmd: '/brief', id: 'brief', group: 0, label: '刷新项目简报', serverBound: true, localOnly: false }),
  Object.freeze({ cmd: '/compact', id: 'compact', group: 1, label: '压缩记忆省额', serverBound: true, localOnly: false }),
  Object.freeze({ cmd: '/clear', id: 'clear', group: 1, label: '开启全新上下文', serverBound: true, localOnly: false }),
  Object.freeze({ cmd: '/feedback', id: 'feedback', group: 2, label: '体验反馈打分', serverBound: false, localOnly: true }),
])

export const SLASH_WHITELIST_BY_CMD = Object.freeze(
  Object.fromEntries(SLASH_WHITELIST_COMMANDS.map((item) => [item.cmd, item])),
)
export const SLASH_WHITELIST_SET = new Set(SLASH_WHITELIST_COMMANDS.map((item) => item.cmd))
export const SERVER_SLASH_COMMAND_IDS = new Set(
  SLASH_WHITELIST_COMMANDS.filter((item) => item.serverBound).map((item) => item.id),
)

// Requires end-of-string or whitespace right after the command token so Unix/API paths
// such as `/usr/local/bin` or `/api/v1/projects` are NOT falsely flagged as CLI commands.
const LEADING_SLASH_CMD_RE = /^(\s*)(\/[a-zA-Z][a-zA-Z0-9_:-]{0,31})(?=$|\s)([\s\S]*)$/
const TYPING_SLASH_QUERY_RE = /^(\/[a-zA-Z0-9_:-]{0,31})$/

export function parseLeadingSlashCommand(rawText) {
  const match = String(rawText ?? '').match(LEADING_SLASH_CMD_RE)
  if (!match) return null
  const leadingSpace = match[1] || ''
  const token = match[2] || ''
  const rest = match[3] || ''
  const cmd = token.toLowerCase()
  const id = cmd.slice(1)
  const spec = SLASH_WHITELIST_BY_CMD[cmd] || null
  if (spec) {
    return {
      kind: 'allowed',
      cmd,
      id: spec.id,
      token,
      leadingSpace,
      rest,
      localOnly: Boolean(spec.localOnly),
      serverBound: Boolean(spec.serverBound),
    }
  }
  return {
    kind: 'blocked',
    cmd,
    id,
    token,
    leadingSpace,
    rest,
    localOnly: false,
    serverBound: false,
  }
}

export function filterWhitelistCommands(query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q || q === '/') return SLASH_WHITELIST_COMMANDS
  return SLASH_WHITELIST_COMMANDS.filter(
    (item) => item.cmd.startsWith(q) || item.cmd.includes(q) || item.label.includes(q),
  )
}

function createInfoCircleSvg(doc) {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.65')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const circle = doc.createElementNS('http://www.w3.org/2000/svg', 'circle')
  circle.setAttribute('cx', '8')
  circle.setAttribute('cy', '8')
  circle.setAttribute('r', '6')
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M8 7v3.6M8 4.8h.01')
  svg.append(circle, path)
  return svg
}

/**
 * Mounts the locked S-D 280px Whisper Floating Slash Palette anchored top-left of C3
 * plus the calm solid-porcelain blocked-command inline whisper above C3.
 */
export function createSlashPalette({
  anchorEl,
  whisperMountEl = null,
  doc,
  onSelectCommand = null,
  onFeedbackAction = null,
} = {}) {
  const d = getDocument(doc)
  if (!d || !anchorEl) return null

  const popEl = createEl(d, 'div', 'v5-slash-pop var-SD hidden')
  popEl.setAttribute('role', 'listbox')
  popEl.setAttribute('aria-label', '快捷指令')
  const listEl = createEl(d, 'div', 'sd-list')
  const footEl = createEl(d, 'div', 'sd-foot', '↑↓ 选择 · Enter 填入 · 系统指令已隔离')
  popEl.append(listEl, footEl)
  anchorEl.appendChild(popEl)

  const whisperEl = createEl(d, 'div', 'v5-cmd-whisper hidden')
  whisperEl.setAttribute('role', 'status')
  whisperEl.setAttribute('aria-live', 'polite')
  ;(whisperMountEl || anchorEl).appendChild(whisperEl)

  let open = false
  let filtered = SLASH_WHITELIST_COMMANDS
  let activeIndex = 0
  let blockedCmd = null
  let dismissedBlockedCmd = null
  let lastPopSig = ''
  let lastWhisperSig = ''

  function renderPopover() {
    const visible = open && filtered.length > 0
    const nextSig = visible ? `${activeIndex}|${filtered.map((c) => c.cmd).join(',')}` : '__closed__'
    if (nextSig === lastPopSig) return
    lastPopSig = nextSig

    popEl.classList.toggle('hidden', !visible)
    listEl.replaceChildren()
    if (!visible) return

    let prevGroup = -1
    filtered.forEach((item, idx) => {
      if (prevGroup !== -1 && item.group !== prevGroup) {
        const sep = createEl(d, 'div', 'sd-sep')
        sep.setAttribute('aria-hidden', 'true')
        listEl.appendChild(sep)
      }
      prevGroup = item.group

      const isActive = idx === activeIndex
      const row = createEl(d, 'button', `sd-row${isActive ? ' is-active' : ''}`)
      row.type = 'button'
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', isActive ? 'true' : 'false')
      row.dataset.slashCmd = item.cmd
      row.dataset.slashId = item.id
      row.dataset.slashIdx = String(idx)
      row.append(createEl(d, 'span', 'sd-cmd', item.cmd), createEl(d, 'span', 'sd-lbl', item.label))

      row.addEventListener('mouseenter', () => {
        if (activeIndex !== idx) {
          activeIndex = idx
          renderPopover()
        }
      })
      row.addEventListener('mousedown', (e) => e.preventDefault?.())
      row.addEventListener('click', () => selectItem(item))
      listEl.appendChild(row)
    })
  }

  function renderWhisper() {
    const visible = Boolean(blockedCmd)
    const nextSig = visible ? String(blockedCmd) : '__hidden__'
    if (nextSig === lastWhisperSig) return
    lastWhisperSig = nextSig

    whisperEl.classList.toggle('hidden', !visible)
    whisperEl.replaceChildren()
    if (!visible) return

    const head = createEl(d, 'div', 'v5-cw-head')
    const titleWrap = createEl(d, 'span', 'v5-cw-title-wrap')
    const iconWrap = createEl(d, 'span', 'v5-cw-icon')
    iconWrap.appendChild(createInfoCircleSvg(d))
    titleWrap.append(iconWrap, createEl(d, 'span', 'v5-cw-title', '系统指令已由平台安全隔离'))
    head.append(titleWrap, createEl(d, 'span', 'v5-cw-guard', `已拦截 ${blockedCmd}`))

    const body = createEl(d, 'p', 'v5-cw-body', BLOCKED_SLASH_WHISPER_TEXT)

    const foot = createEl(d, 'div', 'v5-cw-foot')
    const acts = createEl(d, 'div', 'v5-cw-acts')
    if (typeof onFeedbackAction === 'function') {
      const fbLink = createEl(d, 'button', 'v5-cw-link', '改用 /feedback 反馈体验')
      fbLink.type = 'button'
      fbLink.dataset.slashWhisperAction = 'feedback'
      fbLink.addEventListener('click', () => {
        hideBlockedWhisper()
        onFeedbackAction()
      })
      acts.appendChild(fbLink)
    }
    const dismissBtn = createEl(d, 'button', 'v5-cw-dismiss', '知道了')
    dismissBtn.type = 'button'
    dismissBtn.dataset.slashWhisperDismiss = 'true'
    dismissBtn.addEventListener('click', () => {
      dismissedBlockedCmd = blockedCmd
      blockedCmd = null
      renderWhisper()
    })
    acts.appendChild(dismissBtn)
    foot.append(acts, createEl(d, 'span', 'v5-cw-note', '仅开放 7 条白名单指令'))
    whisperEl.append(head, body, foot)
  }

  function selectItem(item) {
    if (!item) return
    open = false
    blockedCmd = null
    dismissedBlockedCmd = null
    renderPopover()
    renderWhisper()
    onSelectCommand?.(item)
  }

  function close() {
    if (!open) return
    open = false
    renderPopover()
  }

  function showBlockedWhisper(cmd) {
    const clean = String(cmd || '').trim()
    if (!clean) return
    open = false
    dismissedBlockedCmd = null
    blockedCmd = clean.startsWith('/') ? clean : `/${clean}`
    renderPopover()
    renderWhisper()
  }

  function hideBlockedWhisper() {
    if (!blockedCmd && !dismissedBlockedCmd) return
    blockedCmd = null
    dismissedBlockedCmd = null
    renderWhisper()
  }

  function syncFromText(rawText, { enabled = true } = {}) {
    const text = String(rawText ?? '')
    if (!enabled || !text) {
      open = false
      blockedCmd = null
      dismissedBlockedCmd = null
      renderPopover()
      renderWhisper()
      return
    }

    const typingMatch = text.match(TYPING_SLASH_QUERY_RE)
    if (typingMatch) {
      const q = typingMatch[1] || '/'
      const matches = filterWhitelistCommands(q)
      if (matches.length > 0) {
        filtered = matches
        if (activeIndex >= filtered.length) activeIndex = 0
        open = true
        blockedCmd = null
        dismissedBlockedCmd = null
      } else {
        filtered = []
        open = false
        const lower = q.toLowerCase()
        if (dismissedBlockedCmd !== lower) blockedCmd = lower
      }
      renderPopover()
      renderWhisper()
      return
    }

    open = false
    const parsed = parseLeadingSlashCommand(text)
    if (parsed && parsed.kind === 'blocked') {
      if (dismissedBlockedCmd !== parsed.cmd) blockedCmd = parsed.cmd
    } else {
      blockedCmd = null
      dismissedBlockedCmd = null
    }
    renderPopover()
    renderWhisper()
  }

  function handleKeyDown(e) {
    if (!e) return false
    if (open && filtered.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault?.()
        activeIndex = (activeIndex + 1) % filtered.length
        renderPopover()
        return true
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault?.()
        activeIndex = (activeIndex - 1 + filtered.length) % filtered.length
        renderPopover()
        return true
      }
      if (e.key === 'Escape') {
        e.preventDefault?.()
        close()
        return true
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.isComposing) {
        e.preventDefault?.()
        selectItem(filtered[activeIndex] || filtered[0])
        return true
      }
    }
    if (e.key === 'Escape' && blockedCmd) {
      e.preventDefault?.()
      dismissedBlockedCmd = blockedCmd
      blockedCmd = null
      renderWhisper()
      return true
    }
    return false
  }

  function validateBeforeSubmit(rawText) {
    const parsed = parseLeadingSlashCommand(rawText)
    if (!parsed) {
      close()
      hideBlockedWhisper()
      return { allowed: true, blocked: false, slashCommand: null, localAction: null, rest: '' }
    }
    if (parsed.kind === 'blocked') {
      showBlockedWhisper(parsed.cmd)
      return {
        allowed: false,
        blocked: true,
        command: parsed.cmd,
        slashCommand: null,
        localAction: null,
        message: BLOCKED_SLASH_WHISPER_TEXT,
      }
    }
    close()
    hideBlockedWhisper()
    return {
      allowed: true,
      blocked: false,
      command: parsed.cmd,
      slashCommand: parsed.id,
      localAction: parsed.localOnly ? 'feedback' : null,
      rest: parsed.rest.trim(),
    }
  }

  return {
    popEl,
    whisperEl,
    syncFromText,
    handleKeyDown,
    validateBeforeSubmit,
    showBlockedWhisper,
    hideBlockedWhisper,
    close,
    isOpen: () => open && filtered.length > 0,
    getFilteredCommands: () => [...filtered],
    getActiveIndex: () => activeIndex,
    getBlockedCommand: () => blockedCmd,
    destroy: () => {
      popEl.remove?.()
      whisperEl.remove?.()
    },
  }
}

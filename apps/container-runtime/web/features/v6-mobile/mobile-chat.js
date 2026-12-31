// Page 2: Full-Screen Single-Hand WeChat Chat, File Cards, Quote-Replies & Docked Voice/Text Composer.
// Aligned with V6 replyToSeq / replyToExcerpt / fileReceipts protocol; zero innerHTML.

import { createVoiceRecorder } from '../../modules/voice-recorder.js'
import { createAssistantBadge, createMiniDoc, createSignalBars, formatBytes, formatTimeLabel, h, svgIcon } from './mobile-sheets.js'

const NON_CHAT_KINDS = new Set([
  'coordinator_receipt', 'team_activity', 'tool_activity', 'cli_thought', 'cli_action',
  'process_event', 'canvas_focus', 'background_tasks', 'swarm_board_snapshot', 'swarm_board_post',
  'agent_handoff', 'agent_challenge', 'canvas_activity', 'subagent_tree', 'turn_trace',
  'card_response', 'annotation_batch',
])
const GRID_TOOLS = [['upload', 'folder', '传文件'], ['camera', 'camera', '拍照'], ['space', 'grid', '空间面板'], ['vault', 'layers', '资产库']]

const excerptText = (text, maxLen = 22) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? `${s.slice(0, maxLen).trimEnd()}…` : s
}
const getUserMonogram = (me) => {
  const raw = String(me?.displayName || me?.name || me?.email || '').trim()
  return raw ? Array.from(raw)[0].toUpperCase() : '我'
}

export function createMobileChatView({
  doc, win, voiceRecorderFactory = createVoiceRecorder,
  onBack, onOpenSpace, onOpenTasks, onOpenVault, onOpenFile, onOpenPersonalization,
  onSendText, onSendVoice, onFilesPicked, onRemovePendingFile,
  onQuoteMessage, onClearQuote, onCopyText, onNotice, canRecord = () => true,
}) {
  let voiceMode = false, toolGridOpen = false, tasksDismissed = false
  let draft = '', lastStreamSig = '', activeActionsMsgId = ''
  let voiceRecorder = null, pendingFilesRef = []

  const rootEl = h(doc, 'div', { className: 'v6m-page v6m-page-chat', dataset: { page: 'chat' }, hidden: true })
  const titleStrong = h(doc, 'strong', { className: 'v6m-chat-heading', text: '主助理' })
  const statusText = h(doc, 'span', { text: '在线' })
  const headerEl = h(doc, 'header', { className: 'v6m-header v6m-chat-header' }, [
    h(doc, 'button', { type: 'button', className: 'v6m-tool-btn', dataset: { action: 'back' }, 'aria-label': '返回', on: { click: () => onBack?.() } }, svgIcon(doc, 'back', 23)),
    h(doc, 'div', { className: 'v6m-chat-title' }, [
      h(doc, 'button', {
        type: 'button', className: 'v6m-chat-heading-btn', dataset: { action: 'open-personalization' },
        'aria-label': '打开会话个性化设置', on: { click: () => onOpenPersonalization?.() },
      }, titleStrong),
      h(doc, 'button', { type: 'button', className: 'v6m-chat-status', dataset: { action: 'open-tasks' }, on: { click: () => onOpenTasks?.() } }, [
        h(doc, 'i', { className: 'v6m-live-dot', 'aria-hidden': 'true' }), statusText,
      ]),
    ]),
    h(doc, 'button', { type: 'button', className: 'v6m-space-pill', dataset: { action: 'open-space' }, text: '空间', on: { click: () => onOpenSpace?.() } }),
  ])

  const logEl = h(doc, 'div', { className: 'v6m-chat-log', role: 'log', 'aria-live': 'polite' })
  const mainEl = h(doc, 'main', { className: 'v6m-chat-main' }, logEl)
  const taskStripHost = h(doc, 'div', { className: 'v6m-task-strip-host', hidden: true })
  const chipsHost = h(doc, 'div', { className: 'v6m-chips-host', hidden: true })

  const makePicker = (extra = {}) => {
    const inp = h(doc, 'input', {
      type: 'file', hidden: true, 'aria-hidden': 'true', ...extra,
      on: { change: () => { const f = Array.from(inp.files || []); inp.value = ''; if (f.length) { setToolGrid(false); onFilesPicked?.(f) } } },
    })
    return inp
  }
  const fileInput = makePicker({ multiple: true })
  const cameraInput = makePicker({ accept: 'image/*' })
  cameraInput.setAttribute('capture', 'environment')

  const voiceToggleBtn = h(doc, 'button', {
    type: 'button', className: 'v6m-composer-icon', dataset: { action: 'toggle-voice' }, 'aria-label': '语音输入',
    on: { click: () => setVoiceMode(!voiceMode) },
  }, svgIcon(doc, 'speak', 28))

  const textarea = h(doc, 'textarea', {
    className: 'v6m-textarea', placeholder: '发消息…', 'aria-label': '发消息', rows: '1',
    on: {
      input: () => { draft = String(textarea.value || ''); fitTextarea(); updateSendVisibility() },
      keydown: (evt) => { if (evt.key === 'Enter' && !evt.shiftKey && !evt.isComposing) { evt.preventDefault?.(); submitDraft() } },
      focus: () => setToolGrid(false),
    },
  })
  const holdBtn = h(doc, 'button', {
    type: 'button', className: 'v6m-hold-btn', dataset: { action: 'hold-talk' }, 'aria-label': '按住 说话', hidden: true,
  }, h(doc, 'span', { className: 'hold-talk-label', text: '按住 说话' }))
  const toolsBtn = h(doc, 'button', {
    type: 'button', className: 'v6m-composer-icon', dataset: { action: 'toggle-tools' }, 'aria-label': '更多工具', 'aria-expanded': 'false',
    on: { click: () => setToolGrid(!toolGridOpen) },
  }, svgIcon(doc, 'expand', 28))
  const sendBtn = h(doc, 'button', {
    type: 'button', className: 'v6m-send-btn', dataset: { action: 'send' }, text: '发送', hidden: true,
    on: { click: () => submitDraft() },
  })
  const toolGrid = h(doc, 'div', { className: 'v6m-tool-grid', hidden: true }, GRID_TOOLS.map(([act, glyph, label]) =>
    h(doc, 'button', {
      type: 'button', className: 'v6m-grid-btn', dataset: { tool: act },
      on: {
        click: () => {
          setToolGrid(false)
          if (act === 'upload') fileInput.click?.()
          else if (act === 'camera') cameraInput.click?.()
          else if (act === 'space') onOpenSpace?.()
          else if (act === 'vault') onOpenVault?.()
        },
      },
    }, [h(doc, 'span', { className: 'v6m-grid-tile', 'aria-hidden': 'true' }, svgIcon(doc, glyph, 24)), h(doc, 'span', { text: label })]),
  ))

  const dockEl = h(doc, 'footer', { className: 'v6m-dock' }, [
    taskStripHost, chipsHost,
    h(doc, 'div', { className: 'v6m-input-row' }, [voiceToggleBtn, textarea, holdBtn, toolsBtn, sendBtn]),
    toolGrid, fileInput, cameraInput,
  ])
  rootEl.append(headerEl, mainEl, dockEl)

  const fitTextarea = () => {
    textarea.style.height = 'auto'
    const sh = Number(textarea.scrollHeight || 0)
    if (sh > 0) textarea.style.height = `${Math.min(114, Math.max(40, sh))}px`
  }
  const updateSendVisibility = () => { sendBtn.hidden = voiceMode || !(draft.trim() || pendingFilesRef.length > 0) }

  function ensureVoiceRecorder() {
    if (voiceRecorder || typeof voiceRecorderFactory !== 'function') return
    const byId = (id) => doc.getElementById?.(id) || null
    voiceRecorder = voiceRecorderFactory({
      holdButton: holdBtn, hudElement: byId('voice-hud'), hudTimerEl: byId('voice-hud-timer'),
      hudStatusEl: byId('voice-hud-status'), hudHintEl: byId('voice-hud-hint'), hudBarsContainer: byId('voice-hud-bars'),
      canRecord, onSendVoice: (p) => onSendVoice?.(p), onNotice: (m, t) => onNotice?.(m, t || 'warn'),
      onUnsupportedFallback: (m) => { setVoiceMode(false); onNotice?.(m, 'warn') },
    })
  }

  function setVoiceMode(next) {
    voiceMode = Boolean(next)
    textarea.hidden = voiceMode
    holdBtn.hidden = !voiceMode
    voiceToggleBtn.setAttribute('aria-label', voiceMode ? '切换到键盘' : '语音输入')
    voiceToggleBtn.replaceChildren(svgIcon(doc, voiceMode ? 'keyboard' : 'speak', 28))
    if (voiceMode) { setToolGrid(false); ensureVoiceRecorder() }
    else { voiceRecorder?.cancelActive?.(); textarea.focus?.() }
    updateSendVisibility()
  }

  function setToolGrid(open) {
    toolGridOpen = Boolean(open)
    toolGrid.hidden = !toolGridOpen
    toolsBtn.setAttribute('aria-expanded', String(toolGridOpen))
  }

  function submitDraft() {
    const text = draft.trim()
    if (!text && pendingFilesRef.length === 0) return
    draft = ''
    textarea.value = ''
    fitTextarea()
    updateSendVisibility()
    onSendText?.(text)
  }

  function jumpToMessage(targetId) {
    if (!targetId) return
    const target = rootEl.querySelector?.(`[data-msg-id="${targetId}"]`) || doc.getElementById?.(targetId)
    if (!target) return
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    const bubble = target.querySelector?.('.v6m-bubble') || target
    bubble.classList?.add?.('is-highlight')
    win?.setTimeout?.(() => bubble.classList?.remove?.('is-highlight'), 1400)
  }

  function buildFileCardLine(att, mine, initial) {
    const filename = String(att.filename || att.name || '附件文档')
    const hint = att.hasDiff || att.area === 'deliverables' || /\.docx?$/i.test(filename) ? '查看变更对比' : '点击预览'
    const sub = [formatBytes(att.bytes), hint].filter(Boolean).join(' · ')
    const avatar = mine ? h(doc, 'span', { className: 'v6m-avatar', text: initial }) : createAssistantBadge(doc)
    const card = h(doc, 'button', {
      type: 'button', className: 'v6m-bubble v6m-chat-file', dataset: { fileId: String(att.fileId || att.id || filename) },
      on: { click: () => onOpenFile?.({ id: att.fileId || att.id, filename, bytes: att.bytes, area: att.area, diffs: att.diffs, previewText: att.previewText }) },
    }, [h(doc, 'span', { className: 'v6m-file-meta' }, [h(doc, 'strong', { text: filename }), h(doc, 'small', { text: sub })]), createMiniDoc(doc, filename)])
    return h(doc, 'div', { className: `v6m-chat-line${mine ? ' is-outgoing' : ''}` }, [avatar, card])
  }

  function renderStream(snap) {
    const events = Array.isArray(snap.events) ? snap.events : []
    const sig = `${snap.threadId}|${events.length}|${events.at(-1)?.seq ?? events.at(-1)?.id ?? ''}|${snap.archivedCount || 0}|${snap.executorOnline === false ? 0 : 1}|${activeActionsMsgId}`
    if (sig === lastStreamSig) return
    lastStreamSig = sig

    const initial = getUserMonogram(snap.me)
    const msgBySeq = new Map()
    const nodes = []
    let lastTime = ''

    events.forEach((evt, idx) => {
      if (!evt || typeof evt !== 'object') return
      const p = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
      const kind = String(p.kind || evt.kind || 'text')
      if (NON_CHAT_KINDS.has(kind)) return

      const role = evt.actor?.role || (evt.mine ? 'customer' : 'agent')
      const msgId = `v6m-msg-${evt.id || evt.seq || idx}`
      const timeLabel = formatTimeLabel(evt.createdAt)
      if (timeLabel && timeLabel !== lastTime) { lastTime = timeLabel; nodes.push(h(doc, 'time', { className: 'v6m-chat-time', text: timeLabel })) }

      if (kind === 'system' || kind === 'receipt' || role === 'system') {
        const receipt = String(p.body || p.summary || '').trim()
        if (receipt) nodes.push(h(doc, 'div', { className: 'v6m-chat-receipt', text: receipt }))
        return
      }
      if (p.meta?.eventKind === 'materials_landed') {
        const dst = String(p.meta.destinationLabel || (p.meta.destination === 'personal_space' ? '我的资料' : '当前空间'))
        const flist = Array.isArray(p.meta.files) && p.meta.files.length ? p.meta.files : (Array.isArray(p.attachments) ? p.attachments : [])
        const names = flist.map((f) => String(f?.filename || f?.name || '')).filter(Boolean)
        const desc = names.length > 2 ? `${names.slice(0, 2).join('、')} 等 ${flist.length} 份` : (names.join('、') || `${flist.length || 1} 份资料`)
        nodes.push(h(doc, 'div', { className: 'v6m-chat-receipt is-landed', dataset: { eventKind: 'materials_landed' }, text: `已收进「${dst}」· ${desc}` }))
        return
      }

      const mine = role === 'customer'
      const body = String(p.body || p.text || '').trim()
      const atts = [...(Array.isArray(p.attachments) ? p.attachments : []), ...(Array.isArray(p.fileReceipts) ? p.fileReceipts : [])]
      if (body && evt.seq != null) msgBySeq.set(String(evt.seq), { msgId, text: body, author: mine ? String(snap.me?.displayName || '我') : '主助理' })

      if (body) {
        const replySeq = p.replyToSeq ?? evt.replyToSeq
        const linked = replySeq != null ? msgBySeq.get(String(replySeq)) : null
        const ref = p.replyTo || p.quote || (p.replyToExcerpt ? { text: p.replyToExcerpt, msgId: linked?.msgId || '', author: linked?.author || '' } : linked)
        const refText = typeof ref === 'string' ? ref : ref ? `${ref.author ? `${ref.author}：` : ''}${ref.selectedText || ref.text || ref.excerpt || ref.filename || ''}` : ''
        const refTarget = ref && typeof ref === 'object' ? String(ref.msgId || ref.messageId || linked?.msgId || '') : ''

        const stack = [h(doc, 'div', {
          className: 'v6m-bubble v6m-copy-text', text: body,
          on: { click: () => { activeActionsMsgId = activeActionsMsgId === msgId ? '' : msgId; lastStreamSig = ''; renderStream(snap) } },
        })]
        if (refText) {
          stack.push(h(doc, 'button', {
            type: 'button', className: 'v6m-chat-quote', dataset: { refTarget }, 'aria-label': refText, text: excerptText(refText, 24),
            on: { click: () => (ref?.fileId ? onOpenFile?.({ id: ref.fileId, filename: ref.filename || '关联文档' }) : jumpToMessage(refTarget)) },
          }))
        }
        if (activeActionsMsgId === msgId) {
          stack.push(h(doc, 'div', { className: 'v6m-msg-actions' }, [
            h(doc, 'button', { type: 'button', dataset: { action: 'quote-msg' }, on: { click: () => { activeActionsMsgId = ''; onQuoteMessage?.({ msgId, seq: evt.seq ?? null, excerpt: excerptText(body, 60), text: body, author: mine ? (snap.me?.displayName || '我') : '主助理' }) } } }, [svgIcon(doc, 'reply', 14), '引用']),
            h(doc, 'button', { type: 'button', dataset: { action: 'copy-msg' }, on: { click: () => { activeActionsMsgId = ''; onCopyText?.(body) } } }, [svgIcon(doc, 'copy', 14), '复制']),
          ]))
        }
        const avatar = mine ? h(doc, 'span', { className: 'v6m-avatar', text: initial }) : createAssistantBadge(doc)
        nodes.push(h(doc, 'article', { id: msgId, className: `v6m-chat-line${mine ? ' is-outgoing' : ''}`, dataset: { msgId } }, [avatar, h(doc, 'div', { className: 'v6m-chat-stack' }, stack)]))
      }
      for (const att of atts) if (att && (att.filename || att.name)) nodes.push(buildFileCardLine(att, mine, initial))
    })

    if (nodes.length === 0) {
      nodes.push(h(doc, 'article', { className: 'v6m-chat-line' }, [
        createAssistantBadge(doc),
        h(doc, 'div', { className: 'v6m-chat-stack' }, h(doc, 'div', { className: 'v6m-bubble', text: '你好，随时发语音、文字或传文件，我会帮你统筹推进。' })),
      ]))
    } else if (snap.archivedCount > 0 && !events.some((e) => e?.payload?.kind === 'receipt')) {
      nodes.push(h(doc, 'div', { className: 'v6m-chat-receipt', text: `已同步至当前空间 · ${snap.archivedCount} 份历史旧档已隔离` }))
    }
    if (snap.executorOnline === false) {
      nodes.push(h(doc, 'div', { className: 'v6m-chat-receipt', text: '当前执行端暂时离线，已自动通知平台排查，您仍可继续发消息' }))
    }

    logEl.replaceChildren(...nodes)
    mainEl.scrollTop = mainEl.scrollHeight
  }

  function renderTaskStripAndChips(snap) {
    const running = Array.isArray(snap.runningTasks) ? snap.runningTasks : []
    if (running.length > 0 && !tasksDismissed) {
      const summary = running.slice(0, 2).map((t) => `${t.name || '后台任务'}${Number.isFinite(Number(t.progress)) ? ` ${t.progress}%` : t.actionVerb ? ` · ${t.actionVerb}` : ''}`).join(' · ')
      taskStripHost.hidden = false
      taskStripHost.replaceChildren(h(doc, 'div', { className: 'v6m-task-strip' }, [
        h(doc, 'button', { type: 'button', className: 'v6m-task-strip-open', on: { click: () => onOpenTasks?.() } }, [createSignalBars(doc), h(doc, 'span', { text: summary }), svgIcon(doc, 'right', 14)]),
        h(doc, 'button', { type: 'button', className: 'v6m-task-strip-close', 'aria-label': '收起后台进度', on: { click: () => { tasksDismissed = true; taskStripHost.hidden = true } } }, svgIcon(doc, 'close', 14)),
      ]))
    } else { taskStripHost.hidden = true; taskStripHost.replaceChildren() }

    const chips = []
    if (snap.quote?.text) {
      chips.push(h(doc, 'div', { className: 'v6m-quote-chip' }, [
        svgIcon(doc, 'reply', 14),
        h(doc, 'span', { text: `${snap.quote.author ? `${snap.quote.author}：` : ''}${snap.quote.text}` }),
        h(doc, 'button', { type: 'button', 'aria-label': '取消引用', on: { click: () => onClearQuote?.() } }, svgIcon(doc, 'close', 14)),
      ]))
    }
    pendingFilesRef = Array.isArray(snap.pendingFiles) ? snap.pendingFiles : []
    if (pendingFilesRef.length > 0) {
      chips.push(h(doc, 'div', { className: 'v6m-att-chips' }, pendingFilesRef.map((f, idx) =>
        h(doc, 'button', { type: 'button', className: 'v6m-att-chip', on: { click: () => onRemovePendingFile?.(idx) } }, [
          svgIcon(doc, 'attach', 13), h(doc, 'span', { text: String(f.name || f.filename || '附件') }), svgIcon(doc, 'close', 13),
        ]),
      )))
    }
    chipsHost.hidden = chips.length === 0
    chipsHost.replaceChildren(...chips)
    updateSendVisibility()
  }

  return {
    el: rootEl,
    render: (snap) => {
      titleStrong.textContent = String(snap.spaceTitle || '主助理')
      const n = (snap.runningTasks || []).length
      statusText.textContent = snap.executorOnline === false ? '离线 · 排查中' : n > 0 ? `在线 · 后台${n}项运行中` : '在线'
      renderStream(snap)
      renderTaskStripAndChips(snap)
    },
    setVisible: (visible) => { rootEl.hidden = !visible; if (!visible) { setToolGrid(false); voiceRecorder?.cancelActive?.() } },
    setVoiceMode, setToolGrid,
    resetForThread: () => { tasksDismissed = false; lastStreamSig = ''; activeActionsMsgId = ''; setToolGrid(false) },
    getDraft: () => draft,
    setDraft: (val) => { draft = String(val || ''); textarea.value = draft; fitTextarea(); updateSendVisibility() },
    getState: () => ({ voiceMode, toolGridOpen, tasksDismissed, draft }),
    destroy: () => { voiceRecorder?.destroy?.(); voiceRecorder = null; rootEl.remove() },
  }
}

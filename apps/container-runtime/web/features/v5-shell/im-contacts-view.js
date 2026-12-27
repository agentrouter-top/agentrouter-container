// Pure DOM view helpers & zero-jargon copy for XuZhang V5 Owner Contacts & Alias Drawer.
// Safe DOM builders only (h / textContent), zero native dialogs, zero engineering jargon.

import { h, svgEl } from './dom-utils.js'

export const IM_CONTACTS_COPY = Object.freeze({
  title: '我的通讯录与称呼备注',
  footer: '随时可改回默认商务称呼，下一轮对话立即生效。',
  ownerCardTitle: '我的称呼与聊天气氛',
  defaultAlias: '您（商务默认）',
  resetBtnLabel: '一键恢复商务默认',
  resetBusyLabel: '正在恢复…',
  resetDoneBadge: '已恢复商务默认',
  resetToast: '已恢复商务默认称呼，下一条回复立即生效',
  reassureLine: '称呼仅用于聊天互动，所有正式交付文档始终保持商务专业。',
  pendingTitle: '待处理好友申请',
  acceptLabel: '同意',
  rejectLabel: '忽略',
  listTitle: '联系人与称呼备注',
  listEmpty: '开始聊天后，这里会自动记录你和联系人的称呼备注。',
  agentSelfTag: '我的助手',
  peerConnectedTag: '已连协作助手',
  peerPendingTag: '待对方同意',
  mutedTag: '已静音',
  blockedTag: '已屏蔽',
  renameLabel: '改名',
  editLabel: '编辑',
  saveLabel: '保存',
  cancelLabel: '取消',
  muteLabel: '静音',
  unmuteLabel: '取消静音',
  blockLabel: '屏蔽',
  unblockLabel: '解除屏蔽',
  unfriendLabel: '解除连接',
  unfriendConfirmLabel: '确认解除',
  collabTitle: '跨助手协作',
  myCardLabel: '我的助手名片',
  copyCardLabel: '复制我的名片码',
  copyingCardLabel: '正在获取…',
  copiedCardLabel: '已复制 ✓',
  copiedCardToast: '已复制我的助手名片码，可直接发给对方',
  guestCardNotice: '登录正式账号后可生成专属助手名片码',
  cardPlaceholder: '粘贴对方助手名片码…',
  greetingPlaceholder: '附言（可选，如“一起对接二期报价表”）',
  sendRequestLabel: '发送好友申请',
  sendingRequestLabel: '发送中…',
  requestSentMsg: '好友申请已发送，等待对方确认',
  unauthTitle: '登录账号后可管理通讯录与称呼备注',
  unauthSub: '可一键恢复默认商务称呼、备注联系人关系，并与他人助手协作。',
  loadingText: '正在加载通讯录与称呼备注…',
})

const RAW_INTERNAL_LABEL_RE = /(?:^[a-z]+:\/\/|^(?:prj|imc|mpl)_)/i

export function createContactsGlyphSvg(className, d) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 22 22',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('circle', { cx: '9', cy: '7.5', r: '3.2' }, [], d),
      svgEl('path', { d: 'M3.2 17.4c.9-2.8 3.1-4.4 5.8-4.4s4.9 1.6 5.8 4.4' }, [], d),
      svgEl('circle', { cx: '15.8', cy: '8.5', r: '2.1' }, [], d),
      svgEl('path', { d: 'M15.8 13.2c1.6.2 2.9 1.2 3.4 3' }, [], d),
    ],
    d,
  )
}

export function detectContactChannel(contact) {
  if (!contact || typeof contact !== 'object') return 'other'
  if (contact.transportEndpointId) return 'wechat'
  const parts = String(contact.contactUri || '').toLowerCase().split('/').filter(Boolean)
  if (parts.includes('wechat')) return 'wechat'
  if (parts.includes('web')) return 'web'
  if (parts.includes('mobile')) return 'mobile'
  if (contact.contactKind === 'peer_agent') return 'peer'
  return 'other'
}

export function sanitizeDisplayText(raw) {
  const s = String(raw || '').trim()
  if (!s || RAW_INTERNAL_LABEL_RE.test(s)) return ''
  return s
}

export function resolveContactTitle(contact) {
  if (!contact) return '联系人'
  if (contact.isAgentSelf) {
    return sanitizeDisplayText(contact.displayName) || '我的助手'
  }
  const ch = detectContactChannel(contact)
  if (contact.isOwnerSelf) {
    if (ch === 'wechat') return '本人（微信）'
    if (ch === 'web') return '本人（网页）'
    if (ch === 'mobile') return '本人（手机）'
    return '本人'
  }
  const cleanName = sanitizeDisplayText(contact.displayName)
  if (cleanName) return cleanName
  if (contact.contactKind === 'peer_agent') return '协作助手'
  if (ch === 'wechat') return '微信联系人'
  if (ch === 'web') return '网页联系人'
  return '联系人'
}

export function deriveContactMonogram(label) {
  const clean = String(label || '').trim()
  return (clean[0] || '助').toUpperCase()
}

export function buildContactAvatarUrl(contactId) {
  return `/api/container/v1/im/contacts/${encodeURIComponent(String(contactId || ''))}/avatar`
}

export function computePendingInboundCount(contacts, explicitCount = null) {
  if (typeof explicitCount === 'number' && Number.isFinite(explicitCount) && explicitCount >= 0) {
    return Math.floor(explicitCount)
  }
  if (!Array.isArray(contacts)) return 0
  return contacts.filter((c) => c && c.friendshipStatus === 'pending_inbound' && !c.blocked).length
}

export function summarizeOwnerDefaults(ownerSelfContacts) {
  const list = Array.isArray(ownerSelfContacts) ? ownerSelfContacts : []
  let alias = ''
  let vibe = ''
  for (const c of list) {
    if (!c) continue
    if (!alias && String(c.alias || '').trim()) alias = String(c.alias).trim()
    if (!vibe && String(c.vibeNotes || '').trim()) vibe = String(c.vibeNotes).trim()
  }
  const aliasText = alias || IM_CONTACTS_COPY.defaultAlias
  const lineText = vibe ? `当前称呼：${aliasText} · 气氛：${vibe}` : `当前称呼：${aliasText}`
  return { alias, vibe, aliasText, lineText, isCustomized: Boolean(alias || vibe) }
}

export function renderOwnerCardSection(d, { ownerSelfContacts, busyAction, resetConfirmed, onReset }) {
  const summary = summarizeOwnerDefaults(ownerSelfContacts)
  const isResetting = busyAction === 'reset'
  return h('section', { id: 'v5-imc-owner-card', class: 'v5-imc-owner-card' }, [
    h('div', { class: 'v5-imc-owner-top' }, [
      h('div', { class: 'v5-imc-owner-title-wrap' }, [
        h('h3', { class: 'v5-imc-sec-title', text: IM_CONTACTS_COPY.ownerCardTitle }, [], d),
        resetConfirmed
          ? h('span', { id: 'v5-imc-reset-ok', class: 'v5-imc-saved-pill', text: IM_CONTACTS_COPY.resetDoneBadge }, [], d)
          : null,
      ], d),
      h('button', {
        id: 'v5-imc-reset-btn',
        type: 'button',
        class: 'v5-imc-btn-primary',
        disabled: isResetting,
        text: isResetting ? IM_CONTACTS_COPY.resetBusyLabel : IM_CONTACTS_COPY.resetBtnLabel,
        on: { click: () => onReset?.() },
      }, [], d),
    ], d),
    h('p', { id: 'v5-imc-owner-summary', class: 'v5-imc-owner-summary', text: summary.lineText }, [], d),
    h('p', { class: 'v5-imc-reassure', text: IM_CONTACTS_COPY.reassureLine }, [], d),
  ], d)
}

export function renderPendingRequestsSection(d, { pendingInbound, busyAction, onRespond }) {
  if (!Array.isArray(pendingInbound) || pendingInbound.length === 0) return null
  return h('section', { id: 'v5-imc-pending-section', class: 'v5-imc-section' }, [
    h('div', { class: 'v5-imc-sec-head' }, [
      h('h3', {
        class: 'v5-imc-sec-title',
        text: `${IM_CONTACTS_COPY.pendingTitle}（${pendingInbound.length}）`,
      }, [], d),
    ], d),
    h('div', { class: 'v5-imc-pending-list' }, pendingInbound.map((c) => {
      const busy = busyAction === `respond:${c.id}`
      const title = resolveContactTitle(c)
      const note = sanitizeDisplayText(c.friendRequestNote)
      return h('div', { class: 'v5-imc-pending-row', dataset: { imcPendingId: c.id } }, [
        h('div', { class: 'v5-imc-pending-info' }, [
          h('span', { class: 'v5-imc-row-name', text: title }, [], d),
          note ? h('span', { class: 'v5-imc-pending-note', text: `“${note}”` }, [], d) : null,
        ], d),
        h('div', { class: 'v5-imc-row-acts' }, [
          h('button', {
            type: 'button',
            class: 'v5-imc-btn-mini-primary',
            dataset: { imcAccept: c.id },
            disabled: busy,
            text: IM_CONTACTS_COPY.acceptLabel,
            on: { click: () => onRespond?.(c, 'accept') },
          }, [], d),
          h('button', {
            type: 'button',
            class: 'v5-imc-btn-mini-ghost',
            dataset: { imcReject: c.id },
            disabled: busy,
            text: IM_CONTACTS_COPY.rejectLabel,
            on: { click: () => onRespond?.(c, 'reject') },
          }, [], d),
        ], d),
      ], d)
    }), d),
  ], d)
}

function renderInlineEditor(d, contact, { draft, busy, onDraftChange, onSave, onCancel }) {
  const onKeyDown = (e) => {
    if (e?.key === 'Enter') {
      e.preventDefault?.()
      onSave?.(contact)
    } else if (e?.key === 'Escape') {
      e.preventDefault?.()
      e.stopPropagation?.()
      onCancel?.()
    }
  }

  const fields = []
  if (contact.isAgentSelf) {
    fields.push(
      h('label', { class: 'v5-imc-field' }, [
        h('span', { class: 'v5-imc-field-lbl', text: '助手名称' }, [], d),
        h('input', {
          id: 'v5-imc-edit-name',
          type: 'text',
          class: 'v5-imc-input',
          maxlength: '40',
          placeholder: '输入助手名称，如“小序”',
          value: draft.displayName ?? '',
          on: {
            input: (e) => onDraftChange?.('displayName', String(e?.target?.value ?? '')),
            keydown: onKeyDown,
          },
        }, [], d),
      ], d),
    )
  } else {
    fields.push(
      h('label', { class: 'v5-imc-field' }, [
        h('span', { class: 'v5-imc-field-lbl', text: '称呼备注' }, [], d),
        h('input', {
          id: 'v5-imc-edit-alias',
          type: 'text',
          class: 'v5-imc-input',
          maxlength: '32',
          placeholder: contact.isOwnerSelf ? '留空则使用默认称呼“您”' : '如“李工”“王总”',
          value: draft.alias ?? '',
          on: {
            input: (e) => onDraftChange?.('alias', String(e?.target?.value ?? '')),
            keydown: onKeyDown,
          },
        }, [], d),
      ], d),
    )
    if (!contact.isOwnerSelf) {
      fields.push(
        h('label', { class: 'v5-imc-field' }, [
          h('span', { class: 'v5-imc-field-lbl', text: '关系标签' }, [], d),
          h('input', {
            id: 'v5-imc-edit-rel',
            type: 'text',
            class: 'v5-imc-input',
            maxlength: '40',
            placeholder: '如“同事”“客户”“协作方”',
            value: draft.relationshipLabel ?? '',
            on: {
              input: (e) => onDraftChange?.('relationshipLabel', String(e?.target?.value ?? '')),
              keydown: onKeyDown,
            },
          }, [], d),
        ], d),
      )
    }
    fields.push(
      h('label', { class: 'v5-imc-field' }, [
        h('span', { class: 'v5-imc-field-lbl', text: '聊天气氛' }, [], d),
        h('input', {
          id: 'v5-imc-edit-vibe',
          type: 'text',
          class: 'v5-imc-input',
          maxlength: '240',
          placeholder: '如“简洁直接”“轻松幽默”（不影响正式文档）',
          value: draft.vibeNotes ?? '',
          on: {
            input: (e) => onDraftChange?.('vibeNotes', String(e?.target?.value ?? '')),
            keydown: onKeyDown,
          },
        }, [], d),
      ], d),
    )
  }

  return h('div', { id: 'v5-imc-inline-editor', class: 'v5-imc-editor', dataset: { imcEditing: contact.id } }, [
    ...fields,
    h('div', { class: 'v5-imc-editor-acts' }, [
      h('button', {
        id: 'v5-imc-edit-cancel',
        type: 'button',
        class: 'v5-imc-btn-mini-ghost',
        disabled: busy,
        text: IM_CONTACTS_COPY.cancelLabel,
        on: { click: () => onCancel?.() },
      }, [], d),
      h('button', {
        id: 'v5-imc-edit-save',
        type: 'button',
        class: 'v5-imc-btn-mini-primary',
        disabled: busy,
        text: busy ? '保存中…' : IM_CONTACTS_COPY.saveLabel,
        on: { click: () => onSave?.(contact) },
      }, [], d),
    ], d),
  ], d)
}

function buildContactMetaLine(contact) {
  const parts = []
  if (contact.isOwnerSelf) {
    parts.push(`称呼：${String(contact.alias || '').trim() || IM_CONTACTS_COPY.defaultAlias}`)
    if (String(contact.vibeNotes || '').trim()) parts.push(String(contact.vibeNotes).trim())
    return parts.join(' · ')
  }
  if (String(contact.alias || '').trim()) parts.push(`称呼：${String(contact.alias).trim()}`)
  if (String(contact.relationshipLabel || '').trim()) parts.push(String(contact.relationshipLabel).trim())
  if (String(contact.vibeNotes || '').trim()) parts.push(String(contact.vibeNotes).trim())
  if (parts.length === 0 && contact.friendshipStatus === 'accepted') return '可跨助手安全收发消息与只读成果链接'
  return parts.join(' · ')
}

export function renderContactRow(d, contact, ctx) {
  const title = resolveContactTitle(contact)
  const isEditing = ctx.editingId === contact.id
  const isUnfriendConfirm = ctx.unfriendConfirmId === contact.id
  const isBusy = Boolean(ctx.busyAction && ctx.busyAction.endsWith(`:${contact.id}`))
  const tags = []

  if (contact.isAgentSelf) {
    tags.push(h('span', { class: 'v5-imc-tag is-indigo', text: IM_CONTACTS_COPY.agentSelfTag }, [], d))
  } else if (contact.friendshipStatus === 'accepted') {
    tags.push(h('span', { class: 'v5-imc-tag is-emerald', text: IM_CONTACTS_COPY.peerConnectedTag }, [], d))
  } else if (contact.friendshipStatus === 'pending_outbound') {
    tags.push(h('span', { class: 'v5-imc-tag', text: IM_CONTACTS_COPY.peerPendingTag }, [], d))
  }
  if (!contact.isAgentSelf && !contact.isOwnerSelf) {
    if (contact.muted) tags.push(h('span', { class: 'v5-imc-tag', text: IM_CONTACTS_COPY.mutedTag }, [], d))
    if (contact.blocked) tags.push(h('span', { class: 'v5-imc-tag is-danger', text: IM_CONTACTS_COPY.blockedTag }, [], d))
  }

  let avatarEl = null
  if (contact.isAgentSelf) {
    const showImg = !ctx.failedAvatarIds?.has?.(contact.id)
    const imgEl = showImg
      ? h('img', {
          class: 'v5-imc-avatar-img',
          src: buildContactAvatarUrl(contact.id),
          alt: '',
          on: {
            error: (e) => {
              ctx.onAvatarError?.(contact.id)
              e?.target?.remove?.()
            },
          },
        }, [], d)
      : null
    avatarEl = h('span', { class: 'v5-imc-avatar', dataset: { imcAvatar: contact.id } }, [
      h('span', { class: 'v5-imc-avatar-mono', text: deriveContactMonogram(title) }, [], d),
      imgEl,
    ], d)
  }

  const actions = [
    h('button', {
      type: 'button',
      class: 'v5-imc-link-btn',
      dataset: { imcEdit: contact.id },
      disabled: isBusy,
      text: contact.isAgentSelf ? IM_CONTACTS_COPY.renameLabel : IM_CONTACTS_COPY.editLabel,
      on: { click: () => ctx.onStartEdit?.(contact) },
    }, [], d),
  ]

  if (!contact.isAgentSelf && !contact.isOwnerSelf) {
    actions.push(
      h('button', {
        type: 'button',
        class: 'v5-imc-link-btn',
        dataset: { imcMute: contact.id },
        disabled: isBusy,
        text: contact.muted ? IM_CONTACTS_COPY.unmuteLabel : IM_CONTACTS_COPY.muteLabel,
        on: { click: () => ctx.onToggleMute?.(contact) },
      }, [], d),
      h('button', {
        type: 'button',
        class: `v5-imc-link-btn${contact.blocked ? '' : ' is-danger'}`,
        dataset: { imcBlock: contact.id },
        disabled: isBusy,
        text: contact.blocked ? IM_CONTACTS_COPY.unblockLabel : IM_CONTACTS_COPY.blockLabel,
        on: { click: () => ctx.onToggleBlock?.(contact) },
      }, [], d),
    )
    if (contact.friendshipStatus === 'accepted') {
      if (isUnfriendConfirm) {
        actions.push(
          h('button', {
            type: 'button',
            class: 'v5-imc-btn-danger',
            dataset: { imcUnfriendConfirm: contact.id },
            disabled: isBusy,
            text: IM_CONTACTS_COPY.unfriendConfirmLabel,
            on: { click: () => ctx.onConfirmUnfriend?.(contact) },
          }, [], d),
          h('button', {
            type: 'button',
            class: 'v5-imc-link-btn',
            dataset: { imcUnfriendCancel: contact.id },
            disabled: isBusy,
            text: IM_CONTACTS_COPY.cancelLabel,
            on: { click: () => ctx.onCancelUnfriend?.() },
          }, [], d),
        )
      } else {
        actions.push(
          h('button', {
            type: 'button',
            class: 'v5-imc-link-btn is-danger',
            dataset: { imcUnfriend: contact.id },
            disabled: isBusy,
            text: IM_CONTACTS_COPY.unfriendLabel,
            on: { click: () => ctx.onAskUnfriend?.(contact) },
          }, [], d),
        )
      }
    }
  }

  const metaLine = contact.isAgentSelf ? '' : buildContactMetaLine(contact)

  return h('div', {
    class: `v5-imc-row${contact.blocked ? ' is-blocked' : ''}`,
    dataset: { imcContactId: contact.id, imcRole: contact.isAgentSelf ? 'agent_self' : contact.isOwnerSelf ? 'owner_self' : 'other' },
  }, [
    h('div', { class: 'v5-imc-row-main' }, [
      h('div', { class: 'v5-imc-row-left' }, [
        avatarEl,
        h('div', { class: 'v5-imc-row-copy' }, [
          h('div', { class: 'v5-imc-row-title-line' }, [
            h('span', { class: 'v5-imc-row-name', text: title }, [], d),
            ...tags,
          ], d),
          metaLine ? h('div', { class: 'v5-imc-row-meta', text: metaLine }, [], d) : null,
        ], d),
      ], d),
      h('div', { class: 'v5-imc-row-acts' }, actions, d),
    ], d),
    isEditing
      ? renderInlineEditor(d, contact, {
          draft: ctx.editDraft,
          busy: isBusy,
          onDraftChange: ctx.onDraftChange,
          onSave: ctx.onSaveEdit,
          onCancel: ctx.onCancelEdit,
        })
      : null,
  ], d)
}

export function renderCollabSection(d, ctx) {
  const isCopying = ctx.busyAction === 'my_card'
  const isSending = ctx.busyAction === 'send_req'
  const copyBtnText = isCopying
    ? IM_CONTACTS_COPY.copyingCardLabel
    : ctx.cardCopied
      ? IM_CONTACTS_COPY.copiedCardLabel
      : IM_CONTACTS_COPY.copyCardLabel

  return h('section', { id: 'v5-imc-collab-section', class: 'v5-imc-section v5-imc-collab' }, [
    h('h3', { class: 'v5-imc-sec-title', text: IM_CONTACTS_COPY.collabTitle }, [], d),
    h('div', { class: 'v5-imc-mycard-row' }, [
      h('span', { class: 'v5-imc-mycard-lbl', text: IM_CONTACTS_COPY.myCardLabel }, [], d),
      h('button', {
        id: 'v5-imc-copy-card-btn',
        type: 'button',
        class: `v5-imc-btn-ghost${ctx.cardCopied ? ' is-copied' : ''}`,
        disabled: isCopying,
        text: copyBtnText,
        on: { click: () => ctx.onCopyMyCard?.() },
      }, [], d),
    ], d),
    ctx.cardFeedback
      ? h('div', {
          id: 'v5-imc-card-feedback',
          class: `v5-imc-feedback${ctx.cardFeedbackTone === 'warn' ? ' is-warn' : ''}`,
        }, [
          h('span', { text: ctx.cardFeedback }, [], d),
          ctx.cardNeedsLogin && typeof ctx.onOpenIdentityDialog === 'function'
            ? h('button', {
                id: 'v5-imc-guest-login-btn',
                type: 'button',
                class: 'v5-imc-inline-link',
                text: '去登录 →',
                on: { click: () => ctx.onOpenIdentityDialog('login') },
              }, [], d)
            : null,
        ], d)
      : null,
    h('div', { class: 'v5-imc-req-form' }, [
      h('div', { class: 'v5-imc-req-row' }, [
        h('input', {
          id: 'v5-imc-card-input',
          type: 'text',
          class: 'v5-imc-input',
          placeholder: IM_CONTACTS_COPY.cardPlaceholder,
          'aria-label': '对方助手名片码',
          value: ctx.cardInputDraft,
          on: {
            input: (e) => ctx.onCardInputChange?.(String(e?.target?.value ?? '')),
            keydown: (e) => {
              if (e?.key === 'Enter') {
                e.preventDefault?.()
                ctx.onSendFriendRequest?.()
              }
            },
          },
        }, [], d),
        h('button', {
          id: 'v5-imc-send-req-btn',
          type: 'button',
          class: 'v5-imc-btn-primary',
          disabled: isSending,
          text: isSending ? IM_CONTACTS_COPY.sendingRequestLabel : IM_CONTACTS_COPY.sendRequestLabel,
          on: { click: () => ctx.onSendFriendRequest?.() },
        }, [], d),
      ], d),
      h('input', {
        id: 'v5-imc-greeting-input',
        type: 'text',
        class: 'v5-imc-input v5-imc-input-quiet',
        maxlength: '120',
        placeholder: IM_CONTACTS_COPY.greetingPlaceholder,
        'aria-label': '好友申请附言',
        value: ctx.greetingDraft,
        on: {
          input: (e) => ctx.onGreetingChange?.(String(e?.target?.value ?? '')),
          keydown: (e) => {
            if (e?.key === 'Enter') {
              e.preventDefault?.()
              ctx.onSendFriendRequest?.()
            }
          },
        },
      }, [], d),
    ], d),
    ctx.reqFeedback
      ? h('p', {
          id: 'v5-imc-req-feedback',
          class: `v5-imc-feedback${ctx.reqFeedbackTone === 'err' ? ' is-err' : ctx.reqFeedbackTone === 'ok' ? ' is-ok' : ''}`,
          text: ctx.reqFeedback,
        }, [], d)
      : null,
  ], d)
}

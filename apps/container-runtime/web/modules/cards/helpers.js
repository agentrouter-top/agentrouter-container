// Shared copy sanitization, localization labels, ops approval summaries, and contributor derivation
// for Interactive Protocol Cards (`web/modules/cards.js`).

import { sanitizeCustomerText } from '../team-ops.js'

export function sanitizeCardCopy(raw, { stripMdExt = true, definition = null } = {}) {
  let text = sanitizeCustomerText(raw, { stripMdExt, definition })
  if (!text) return ''
  text = text.replace(/1\s*键/g, '一键')
  text = text.replace(/槽位/g, '待完善项')
  return text
}

export function resolveDeliverablePlaceholderCount(card, file = null) {
  const direct = Number(file?.placeholderCount ?? card?.placeholderCount)
  if (Number.isFinite(direct) && direct > 0) return Math.floor(direct)
  if (Array.isArray(card?.metrics)) {
    for (const m of card.metrics) {
      const lbl = String(m?.label || '')
      if (/待替换|待完善|占位/.test(lbl)) {
        const val = Number(m?.value)
        if (Number.isFinite(val) && val > 0) return Math.floor(val)
      }
    }
  }
  return 0
}

const CARD_LABEL_ZH = {
  'Request Changes': '提交修改意见',
  'Save Selected to Vault': '写入企业资料库',
  Skip: '暂不保存',
  'Approve & Continue': '确认下单并付款',
  'Request Revision': '调整方案',
  Cancel: '暂不委托',
  Submit: '提交信息',
}

export const DELEGATION_LEVEL_LABELS = {
  shadow: 'Shadow · 只查不动',
  approval_always: 'Approval-Always · 默认锁定常开',
  single_rule_whitelist: 'Single-Rule Whitelist · 单条白名单',
}

export const APPROVAL_STATUS_LABELS = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已驳回',
  callback_sent: '已回执',
  callback_failed: '回执失败',
  recovered_upstream: '已上游恢复',
}

export function resolveOpsApprovalSummary({ approvalStatus = 'pending', rawSummary = '' } = {}) {
  switch (approvalStatus) {
    case 'approved':
      return '审批已通过，正在向受审计执行端发送变更回执…'
    case 'callback_sent':
      return '渠道切换提案已批准，变更审计记录已归档。'
    case 'rejected':
      return '已驳回本次切换提案，维持当前渠道与路由配置不变。'
    case 'recovered_upstream':
      return '上游探针已恢复正常，原待审批处置方案已自动归档失效。'
    case 'callback_failed':
      return '审批已通过，但受审计执行端回执发送失败，请核查运维通道。'
    case 'pending':
    default:
      return rawSummary || '所有拟执行变更须经人工审批放行，默认开启 Approval-Always 门禁。'
  }
}

export function localizeLabel(label) {
  if (typeof label !== 'string' || !label) return label
  if (Object.prototype.hasOwnProperty.call(CARD_LABEL_ZH, label)) {
    return CARD_LABEL_ZH[label]
  }
  return label
}

export function resolveCardContributors({
  card,
  actor = null,
  eventSeq = null,
  events = [],
  definition = null,
} = {}) {
  const specMap = new Map()
  for (const s of definition?.agentProfile?.specialists || []) {
    if (s?.id) specMap.set(s.id, s)
  }

  const out = []
  const seen = new Set()
  const pushRole = (role, explicitLabel, summary) => {
    const key = role || explicitLabel
    if (!key || seen.has(key)) return
    seen.add(key)
    const spec = role ? specMap.get(role) : null
    const rawTone = spec?.tone || 'neutral'
    const calmTone = rawTone === 'reject' || spec?.canChallenge ? 'twilight' : rawTone
    out.push({
      role: role || explicitLabel,
      label: explicitLabel || spec?.label || role,
      tone: calmTone,
      summary: sanitizeCardCopy(summary || '', { definition }),
    })
  }

  if (Array.isArray(card?.contributors) && card.contributors.length > 0) {
    for (const c of card.contributors) {
      pushRole(c?.role, c?.label, c?.summary)
    }
    return out
  }

  const targetWaveId = actor?.waveId || null
  const upperSeq = Number.isFinite(Number(eventSeq)) ? Number(eventSeq) : Infinity
  const priorEvents = (Array.isArray(events) ? events : []).filter(
    (e) => e && (e.seq === undefined || Number(e.seq) < upperSeq),
  )

  for (const evt of priorEvents) {
    const p = evt?.payload
    if (!p) continue
    if (targetWaveId) {
      const evtWave = evt.actor?.waveId || p.waveId
      if (evtWave && evtWave !== targetWaveId) continue
    }
    if (p.kind === 'team_activity') {
      pushRole(p.agentRole, p.agentLabel)
    } else if (p.kind === 'agent_challenge') {
      pushRole(p.challengerRole, p.challengerLabel)
      pushRole(p.targetRole, p.targetLabel)
    }
  }

  if (actor?.agentRole || actor?.agentLabel) {
    pushRole(actor.agentRole, actor.agentLabel)
  }

  return out
}

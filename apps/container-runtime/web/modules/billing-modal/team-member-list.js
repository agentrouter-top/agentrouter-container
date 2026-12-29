// Organization member quota list and per-member monthly spend limit editor.

import { formatCompactTokens } from '../state.js'
import { isOpaqueAccountId } from '../../kit/commerce-kit.js'
import { discreetAccountHandle, friendlyMemberName, makeEl } from './helpers.js'

const ROLE_LABELS = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
}

export function renderTeamMembersSection(
  container,
  { currentOrg, orgUsage, isAdmin, onUpdateMemberLimit },
) {
  const membersSection = makeEl('section', 'billing-section')
  const memHead = makeEl('div', 'billing-section-head')
  memHead.append(
    makeEl('h4', '', '成员额度与本月消耗'),
    makeEl('span', 'muted small', '设限仅管控该成员本人，不影响同事'),
  )
  membersSection.appendChild(memHead)

  const members = Array.isArray(orgUsage?.members) ? orgUsage.members : []
  const listWrap = makeEl('div', 'billing-member-list')
  if (members.length === 0) {
    listWrap.appendChild(makeEl('p', 'muted small', '正在加载成员消耗明细…'))
  } else {
    for (const m of members) {
      const row = makeEl('div', 'billing-member-row')
      const top = makeEl('div', 'billing-member-top')
      const identityWrap = makeEl('div', 'billing-member-id')
      const memberName = friendlyMemberName(m)
      identityWrap.append(
        makeEl('strong', 'billing-member-name', memberName),
        makeEl('span', 'billing-role-pill', ROLE_LABELS[m.role] || m.role),
      )
      const handle = discreetAccountHandle(m.subject)
      if (handle && handle !== memberName) {
        const handleEl = makeEl('span', 'billing-member-handle', handle)
        if (isOpaqueAccountId(m.subject)) handleEl.title = m.subject
        identityWrap.appendChild(handleEl)
      }

      const hasCap = m.monthlyTokenLimit !== null && m.monthlyTokenLimit !== undefined
      const used = Number(m.monthlyTokensUsed || 0)
      const capNum = hasCap ? Number(m.monthlyTokenLimit) : null
      const capReached = hasCap && used >= capNum

      const quotaBadge = makeEl(
        'span',
        `billing-quota-badge${capReached ? ' is-blocked' : hasCap ? ' is-capped' : ''}`,
        hasCap
          ? capReached
            ? `已达上限 (${formatCompactTokens(used)} / ${formatCompactTokens(capNum)})`
            : `月限额 ${formatCompactTokens(capNum)} · 已用 ${formatCompactTokens(used)}`
          : `全员共用 · 本月已用 ${formatCompactTokens(used)}`,
      )
      top.append(identityWrap, quotaBadge)
      row.appendChild(top)

      if (hasCap && capNum > 0) {
        const pct = Math.min(100, Math.round((used / capNum) * 100))
        const bar = makeEl('div', 'billing-member-bar')
        const fill = makeEl('span', `billing-member-bar-fill${capReached ? ' is-blocked' : ''}`)
        fill.style.width = `${Math.max(used > 0 ? 3 : 0, pct)}%`
        bar.appendChild(fill)
        row.appendChild(bar)
      }

      if (isAdmin) {
        const ctrlRow = makeEl('div', 'billing-member-controls')
        const modeWrap = makeEl('div', 'billing-mode-pills')
        const sharedBtn = makeEl(
          'button',
          `billing-mini-pill${!hasCap ? ' is-active' : ''}`,
          '全员共用',
        )
        sharedBtn.type = 'button'
        const capBtn = makeEl(
          'button',
          `billing-mini-pill${hasCap ? ' is-active' : ''}`,
          '设月度限额',
        )
        capBtn.type = 'button'

        const editorWrap = makeEl('div', `billing-limit-editor${hasCap ? '' : ' hidden'}`)
        const limitInput = document.createElement('input')
        limitInput.type = 'number'
        limitInput.min = '0'
        limitInput.step = '10000'
        limitInput.value = String(hasCap ? capNum : 200_000)
        limitInput.placeholder = '月算力上限'
        limitInput.setAttribute('aria-label', `${memberName} 月度算力上限`)

        const saveBtn = makeEl('button', 'btn btn-secondary billing-save-limit-btn', '保存限额')
        saveBtn.type = 'button'
        saveBtn.addEventListener('click', async () => {
          const val = Number(limitInput.value)
          if (!Number.isInteger(val) || val < 0) return
          saveBtn.disabled = true
          try {
            await onUpdateMemberLimit?.(currentOrg.id, m.subject, val)
          } finally {
            saveBtn.disabled = false
          }
        })
        editorWrap.append(limitInput, saveBtn)

        sharedBtn.addEventListener('click', async () => {
          if (!hasCap) return
          sharedBtn.disabled = true
          try {
            await onUpdateMemberLimit?.(currentOrg.id, m.subject, null)
          } finally {
            sharedBtn.disabled = false
          }
        })
        capBtn.addEventListener('click', () => {
          capBtn.classList.add('is-active')
          sharedBtn.classList.remove('is-active')
          editorWrap.classList.remove('hidden')
          limitInput.focus()
        })

        modeWrap.append(sharedBtn, capBtn)
        ctrlRow.append(modeWrap, editorWrap)
        row.appendChild(ctrlRow)
      }

      listWrap.appendChild(row)
    }
  }
  membersSection.appendChild(listWrap)
  container.appendChild(membersSection)
}

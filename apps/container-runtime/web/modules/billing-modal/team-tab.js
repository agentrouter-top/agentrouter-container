// Team & Quota Tab: Organization creation, company pool tiles, member quotas, and member invite form.

import { formatCompactTokens, formatYuan } from '../state.js'
import { selectTeamSeatsSummary } from '../../kit/commerce-kit.js'
import { makeEl, renderMetricTiles } from './helpers.js'
import { renderTeamMembersSection } from './team-member-list.js'

function renderEmptyOrgCreateCard(container, onCreateOrg) {
  const emptyCard = makeEl('section', 'drawer-studio-card billing-org-create-card')
  emptyCard.append(
    makeEl('h4', '', '创建企业统一付费账户'),
    makeEl(
      'p',
      'muted small',
      '一家公司只需维护一个统一钱包与一张团队月卡，所有员工共享公司额度；管理员可按需为个别成员设置独立月度限额（到达限额仅暂停本人，绝不影响其他同事）。',
    ),
  )
  const form = document.createElement('form')
  form.className = 'stack-sm mt-3'
  const nameField = makeEl('label', 'field')
  nameField.appendChild(makeEl('span', '', '企业或团队名称 *'))
  const nameInput = document.createElement('input')
  nameInput.type = 'text'
  nameInput.required = true
  nameInput.maxLength = 120
  nameInput.placeholder = '例如：星辰信息技术有限公司'
  nameInput.id = 'org-create-name-input'
  nameField.appendChild(nameInput)

  const errEl = makeEl('p', 'error-text hidden')
  const btn = makeEl('button', 'btn btn-primary btn-touch full-width', '一键创建企业统一付费账户')
  btn.type = 'submit'
  btn.id = 'btn-create-org-submit'

  form.append(nameField, errEl, btn)
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    errEl.classList.add('hidden')
    const name = nameInput.value.trim()
    if (!name) return
    btn.disabled = true
    try {
      await onCreateOrg?.({ name, switchContext: true })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      btn.disabled = false
    }
  })
  emptyCard.appendChild(form)
  container.appendChild(emptyCard)
}

function renderAddMemberCard(container, { currentOrg, onAddMember }) {
  const addBox = makeEl('section', 'drawer-studio-card')
  addBox.appendChild(makeEl('h4', '', '添加团队成员'))
  const form = document.createElement('form')
  form.className = 'stack-sm mt-3'

  const grid = makeEl('div', 'billing-form-grid')
  const subjField = makeEl('label', 'field')
  subjField.appendChild(makeEl('span', '', '成员账号 / 用户名 *'))
  const subjInput = document.createElement('input')
  subjInput.type = 'text'
  subjInput.required = true
  subjInput.placeholder = '输入成员的登录账号或用户名'
  subjInput.autocomplete = 'off'
  subjInput.id = 'org-add-member-subject'
  subjField.appendChild(subjInput)

  const nameField = makeEl('label', 'field')
  nameField.appendChild(makeEl('span', '', '成员称呼（可选）'))
  const nameInput = document.createElement('input')
  nameInput.type = 'text'
  nameInput.placeholder = '例如：张工'
  nameInput.id = 'org-add-member-name'
  nameField.appendChild(nameInput)
  grid.append(subjField, nameField)

  const capRow = makeEl('div', 'billing-form-grid')
  const modeField = makeEl('label', 'field')
  modeField.appendChild(makeEl('span', '', '额度模式'))
  const modeSel = document.createElement('select')
  modeSel.id = 'org-add-member-mode'
  for (const [val, label] of [
    ['shared', '全员共用（不设个人上限）'],
    ['capped', '设月度限额（超限仅暂停本人）'],
  ]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = label
    modeSel.appendChild(opt)
  }
  modeField.appendChild(modeSel)

  const limitField = makeEl('label', 'field hidden')
  limitField.appendChild(makeEl('span', '', '月度算力上限'))
  const limitInput = document.createElement('input')
  limitInput.type = 'number'
  limitInput.min = '0'
  limitInput.step = '10000'
  limitInput.value = '100000'
  limitInput.id = 'org-add-member-limit'
  limitField.appendChild(limitInput)
  capRow.append(modeField, limitField)

  modeSel.addEventListener('change', () => {
    limitField.classList.toggle('hidden', modeSel.value !== 'capped')
  })

  const errEl = makeEl('p', 'error-text hidden')
  const submitBtn = makeEl('button', 'btn btn-primary btn-touch full-width', '添加成员到企业账户')
  submitBtn.type = 'submit'
  submitBtn.id = 'btn-add-member-submit'

  form.append(grid, capRow, errEl, submitBtn)
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    errEl.classList.add('hidden')
    const subj = subjInput.value.trim()
    if (!subj) return
    submitBtn.disabled = true
    try {
      await onAddMember?.(currentOrg.id, {
        subject: subj,
        displayName: nameInput.value.trim() || undefined,
        role: 'member',
        monthlyTokenLimit: modeSel.value === 'capped' ? Number(limitInput.value) : null,
      })
      subjInput.value = ''
      nameInput.value = ''
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    } finally {
      submitBtn.disabled = false
    }
  })
  addBox.appendChild(form)
  container.appendChild(addBox)
}

export function renderTeamAndQuotaTab(
  container,
  {
    billing,
    caps,
    cpy,
    selectedOrgId,
    orgUsage,
    allowSimulated,
    onCreateOrg,
    onSelectOrg,
    onSwitchContext,
    onAddMember,
    onUpdateMemberLimit,
    onTopUpOrg,
    onSelectTab,
  },
) {
  const teamSummary = selectTeamSeatsSummary({
    billing,
    orgUsage,
    selectedOrgId,
    capabilities: caps,
  })
  const orgs = teamSummary.organizations

  if (orgs.length === 0) {
    renderEmptyOrgCreateCard(container, onCreateOrg)
    return
  }

  const currentOrg = teamSummary.currentOrg
  const isAdmin = teamSummary.isAdmin
  const isCurrentActive = teamSummary.isCurrentActive

  // Org Header & Selector
  const orgHeader = makeEl('section', 'billing-payer-bar')
  const left = makeEl('div', 'billing-payer-info')
  left.append(
    makeEl('span', 'billing-payer-badge is-org', isCurrentActive ? '当前生效企业' : '企业账户'),
    makeEl('strong', 'billing-payer-name', currentOrg.name),
  )
  orgHeader.appendChild(left)

  const rightActions = makeEl('div', 'billing-org-head-actions')
  if (orgs.length > 1) {
    const sel = document.createElement('select')
    sel.className = 'billing-payer-select'
    for (const o of orgs) {
      const opt = document.createElement('option')
      opt.value = o.id
      opt.textContent = o.name
      if (o.id === currentOrg.id) opt.selected = true
      sel.appendChild(opt)
    }
    sel.addEventListener('change', (e) => onSelectOrg?.(e.target.value))
    rightActions.appendChild(sel)
  }
  if (!isCurrentActive) {
    const useBtn = makeEl('button', 'btn btn-secondary btn-touch', '设为当前付费账户')
    useBtn.type = 'button'
    useBtn.addEventListener('click', () => void onSwitchContext?.(currentOrg.id))
    rightActions.appendChild(useBtn)
  }
  orgHeader.appendChild(rightActions)
  container.appendChild(orgHeader)

  // Unified Company Pool Summary Tiles
  const metrics = makeEl('div', 'card-metrics-grid billing-metrics-grid')
  const orgSub = orgUsage?.activeSubscription || currentOrg.activeSubscription || null
  const orgSubText = orgSub
    ? `剩 ${formatCompactTokens(orgSub.monthlyTokensRemaining)} / ${formatCompactTokens(orgSub.monthlyTokensTotal)}`
    : '未开通月卡'
  renderMetricTiles(metrics, [
    {
      label: '企业统一余额',
      value: formatYuan(orgUsage?.balanceCredits ?? currentOrg.balanceCredits, cpy),
      sub: '全员共用同一钱包',
    },
    {
      label: '企业共享月卡',
      value: orgSub ? orgSub.planLabel : '按量计费',
      sub: orgSubText,
    },
    {
      label: `本月消耗 (${orgUsage?.periodKey || '当月'})`,
      value: `${formatCompactTokens(orgUsage?.totalBillableTokens || 0)} 算力`,
      sub:
        Number(orgUsage?.totalOverageCreditsCharged || 0) > 0
          ? `钱包计费 ${formatYuan(orgUsage.totalOverageCreditsCharged, cpy)}`
          : `${currentOrg.memberCount} 位成员`,
    },
  ])
  container.appendChild(metrics)

  if (isAdmin) {
    const quickBar = makeEl('div', 'billing-org-quickbar')
    if (allowSimulated) {
      const topBtn = makeEl('button', 'btn btn-secondary btn-touch', '+ 为企业钱包模拟充入 ¥500')
      topBtn.type = 'button'
      topBtn.addEventListener('click', async () => {
        topBtn.disabled = true
        try {
          await onTopUpOrg?.(currentOrg.id, 50_000)
        } finally {
          topBtn.disabled = false
        }
      })
      quickBar.appendChild(topBtn)
    }
    const passBtn = makeEl('button', 'btn btn-ghost btn-touch', '开通 / 续费企业月卡 ›')
    passBtn.type = 'button'
    passBtn.addEventListener('click', async () => {
      if (!isCurrentActive) await onSwitchContext?.(currentOrg.id)
      onSelectTab?.('wallet')
    })
    quickBar.appendChild(passBtn)
    container.appendChild(quickBar)
  }

  renderTeamMembersSection(container, { currentOrg, orgUsage, isAdmin, onUpdateMemberLimit })

  if (isAdmin) {
    renderAddMemberCard(container, { currentOrg, onAddMember })
  }

  // Secondary collapse to create another organization
  const createMore = document.createElement('details')
  createMore.className = 'quick-optional-details'
  const sum = document.createElement('summary')
  sum.textContent = '+ 新建另一个企业统一账户'
  createMore.appendChild(sum)
  const moreForm = document.createElement('form')
  moreForm.className = 'inline-form mt-3'
  const moreInput = document.createElement('input')
  moreInput.type = 'text'
  moreInput.required = true
  moreInput.placeholder = '输入新企业名称'
  const moreBtn = makeEl('button', 'btn btn-secondary btn-touch', '创建')
  moreBtn.type = 'submit'
  moreForm.append(moreInput, moreBtn)
  moreForm.addEventListener('submit', async (e) => {
    e.preventDefault()
    const name = moreInput.value.trim()
    if (!name) return
    moreBtn.disabled = true
    try {
      await onCreateOrg?.({ name, switchContext: true })
      moreInput.value = ''
    } finally {
      moreBtn.disabled = false
    }
  })
  createMore.appendChild(moreForm)
  container.appendChild(createMore)
}

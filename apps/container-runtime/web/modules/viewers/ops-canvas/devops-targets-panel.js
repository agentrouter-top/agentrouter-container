// In-canvas 「接入配置（Git 仓库 / 网页部署底座 / 服务器 SSH）」 summary, controller & quick-action panel (pure DOM).

import {
  DEVOPS_TARGET_KINDS,
  ENV_SCOPE_LABELS,
  KIND_META,
  SSH_POLICY_LABELS,
  deleteProjectDevopsTarget,
  listProjectDevopsTargets,
  summarizeDevopsTargets,
} from './devops-targets-api.js'
import { createDevopsTargetsModalController } from './devops-targets-modal.js'
import { makeEl } from './probes-and-vendors.js'

export function renderDevopsStatusChips(targets = [], { compact = false } = {}) {
  const summary = summarizeDevopsTargets(targets)
  const row = makeEl('div', `mp-devops-chip-row${compact ? ' is-compact' : ''}`)
  const entries = [
    { kind: 'git_repo', bound: summary.hasGit, count: summary.counts.git_repo },
    { kind: 'agentdeploy_app', bound: summary.hasWebDeploy, count: summary.counts.agentdeploy_app },
    { kind: 'ssh_host', bound: summary.hasSsh, count: summary.counts.ssh_host },
  ]
  for (const item of entries) {
    if (compact && !item.bound) continue
    const meta = KIND_META[item.kind]
    const label = item.bound ? `${meta.readyChip}${item.count > 1 ? ` ×${item.count}` : ''}` : meta.idleChip
    const chip = makeEl('span', `mp-devops-status-chip ${item.bound ? 'is-bound' : 'is-idle'}`, label)
    chip.dataset.targetKind = item.kind
    row.appendChild(chip)
  }
  return row
}

function renderTargetBadgesAndMeta(target) {
  const pills = makeEl('div', 'mp-ops-pill-row')
  const meta = KIND_META[target.kind]
  pills.append(
    makeEl('span', `ops-badge mp-devops-kind-badge is-${target.kind}`, meta.label),
    makeEl('strong', 'mp-devops-target-label', target.label),
  )

  const cfg = target.config || {}
  let detailLine = ''
  if (target.kind === 'git_repo') {
    pills.appendChild(makeEl('span', 'ops-badge mp-badge-protect', '分支保护：禁止直推 main'))
    pills.appendChild(makeEl('span', 'ops-meta-pill', `工作分支 ${cfg.workBranchPrefix || 'xgf/'}*`))
    detailLine = `${cfg.repoUrl || '未填仓库地址'} · 默认分支 ${cfg.defaultBranch || 'main'}`
  } else if (target.kind === 'agentdeploy_app') {
    const scope = ENV_SCOPE_LABELS[cfg.environmentScope] || '预览'
    const scopeCls = cfg.environmentScope === 'production' ? 'tone-down' : cfg.environmentScope === 'staging' ? 'tone-degraded' : 'tone-healthy'
    pills.appendChild(makeEl('span', `mp-status-pill ${scopeCls}`, `环境：${scope}`))
    if (cfg.appId) pills.appendChild(makeEl('code', 'ops-tl-code', cfg.appId))
    detailLine = cfg.previewUrl
      ? `${cfg.previewUrl} · 端口 ${cfg.port || 3000} · 健康检查 ${cfg.healthPath || '/healthz'}`
      : `${cfg.providerBaseUrl || ''} · 端口 ${cfg.port || 3000} · 健康检查 ${cfg.healthPath || '/healthz'}`
  } else if (target.kind === 'ssh_host') {
    const policy = SSH_POLICY_LABELS[cfg.policyMode] || '变更需审批'
    pills.appendChild(makeEl('span', 'ops-badge mp-badge-readonly', `策略：${policy}`))
    if (Array.isArray(cfg.pinnedFingerprints) && cfg.pinnedFingerprints.length > 0) {
      pills.appendChild(makeEl('span', 'ops-meta-pill', `指纹已固定 (${cfg.pinnedFingerprints.length})`))
    }
    detailLine = `${cfg.user || 'root'}@${cfg.host || '-'}:${cfg.port || 22} · 目录 ${cfg.workspaceRoot || '/'}`
  }

  const secretPill = makeEl(
    'span',
    `ops-meta-pill mp-devops-secret-pill${target.hasSecret ? ' is-set' : ''}`,
    target.hasSecret ? `密钥已加密${target.secretHint ? ` · ${target.secretHint}` : ''}` : '未存密钥',
  )
  pills.appendChild(secretPill)
  return { pills, detailLine }
}

export function renderDevopsTargetsPanel({
  targets = [],
  loading = false,
  error = '',
  confirmDeleteId = null,
  deletingId = null,
  onOpenModal,
  onRequestDeleteConfirm,
  onCancelDelete,
  onConfirmDelete,
}) {
  const summary = summarizeDevopsTargets(targets)
  const panel = makeEl('section', 'ops-panel mp-devops-targets-panel')
  panel.id = 'mp-devops-targets-panel'
  panel.setAttribute('aria-label', '小工坊接入配置')

  const head = makeEl('div', 'ops-panel-head is-wrap')
  const titleBox = makeEl('div', 'mp-devops-head-left')
  titleBox.append(
    makeEl('h3', 'ops-panel-title', '接入配置（Git 仓库 / 网页部署底座 / 服务器 SSH）'),
    renderDevopsStatusChips(summary.targets),
  )

  const addBtn = makeEl('button', 'ops-btn-subtle mp-devops-add-btn', '+ 新增接入')
  addBtn.type = 'button'
  addBtn.id = 'btn-mp-add-devops-target'
  addBtn.dataset.testid = 'btn-devops-add-target'
  addBtn.addEventListener('click', () => onOpenModal?.({ kind: 'git_repo', target: null }))

  head.append(titleBox, addBtn)
  panel.appendChild(head)

  if (error) {
    const errEl = makeEl('div', 'mp-devops-error-banner', error)
    errEl.setAttribute('role', 'alert')
    panel.appendChild(errEl)
  }

  if (loading && summary.targets.length === 0) {
    panel.appendChild(makeEl('div', 'ops-empty-muted', '正在读取当前工程接入配置…'))
    return panel
  }

  if (summary.targets.length === 0) {
    const emptyWrap = makeEl('div', 'mp-devops-empty-box')
    emptyWrap.appendChild(
      makeEl(
        'p',
        'ops-panel-sub',
        '按需绑定 Git 代码仓库、AgentRouter 网页部署底座或客户服务器 SSH。所有 Token 与私钥仅支持只写加密入库，永不回显且不写入工作区文件。',
      ),
    )
    const quickRow = makeEl('div', 'mp-devops-quick-row')
    for (const kind of DEVOPS_TARGET_KINDS) {
      const btn = makeEl('button', 'ops-btn-subtle mp-devops-quick-btn', KIND_META[kind].addLabel)
      btn.type = 'button'
      btn.dataset.testid = `btn-devops-quick-${kind}`
      btn.addEventListener('click', () => onOpenModal?.({ kind, target: null }))
      quickRow.appendChild(btn)
    }
    emptyWrap.appendChild(quickRow)
    panel.appendChild(emptyWrap)
    return panel
  }

  const list = makeEl('div', 'mp-devops-target-list')
  for (const target of summary.targets) {
    const row = makeEl('article', 'mp-devops-target-item')
    row.dataset.targetId = target.id
    row.dataset.targetKind = target.kind

    const info = makeEl('div', 'mp-devops-target-info')
    const { pills, detailLine } = renderTargetBadgesAndMeta(target)
    info.append(pills, makeEl('div', 'mp-devops-target-detail', detailLine))

    const actions = makeEl('div', 'mp-devops-target-actions')
    if (target.kind === 'agentdeploy_app' && target.config.previewUrl) {
      const openLink = makeEl('a', 'ops-btn-subtle mp-web-open-link', '打开预览 ↗')
      openLink.href = target.config.previewUrl
      openLink.target = '_blank'
      openLink.rel = 'noopener noreferrer'
      actions.appendChild(openLink)
    }

    const editBtn = makeEl('button', 'ops-btn-subtle', '编辑')
    editBtn.type = 'button'
    editBtn.dataset.testid = `btn-devops-edit-${target.id}`
    editBtn.addEventListener('click', () => onOpenModal?.({ kind: target.kind, target }))
    actions.appendChild(editBtn)

    if (confirmDeleteId === target.id) {
      const confirmBtn = makeEl(
        'button',
        'ops-btn-subtle mp-devops-danger-btn',
        deletingId === target.id ? '删除中…' : '确认解绑',
      )
      confirmBtn.type = 'button'
      confirmBtn.disabled = deletingId === target.id
      confirmBtn.dataset.testid = `btn-devops-confirm-del-${target.id}`
      confirmBtn.addEventListener('click', () => onConfirmDelete?.(target))

      const cancelBtn = makeEl('button', 'ops-btn-subtle', '取消')
      cancelBtn.type = 'button'
      cancelBtn.disabled = deletingId === target.id
      cancelBtn.addEventListener('click', () => onCancelDelete?.())
      actions.append(confirmBtn, cancelBtn)
    } else {
      const delBtn = makeEl('button', 'ops-btn-subtle mp-devops-del-btn', '解绑')
      delBtn.type = 'button'
      delBtn.dataset.testid = `btn-devops-del-${target.id}`
      delBtn.addEventListener('click', () => onRequestDeleteConfirm?.(target.id))
      actions.appendChild(delBtn)
    }

    row.append(info, actions)
    list.appendChild(row)
  }
  panel.appendChild(list)
  return panel
}

export function createDevopsTargetsController({ getProjectId, getFetchFn, isDestroyed, renderAll }) {
  const state = {
    projectId: null,
    targets: [],
    loading: false,
    error: '',
    confirmDeleteId: null,
    deletingId: null,
    reqToken: 0,
  }

  const modal = createDevopsTargetsModalController({
    getProjectId,
    getFetchFn,
    onSaved: () => {
      const pid = getProjectId()
      if (pid) void load(pid, { force: true })
    },
  })

  async function load(projectId, { force = false, skipInitialRender = false } = {}) {
    if (!projectId) return
    if (!force && state.projectId === projectId && (state.loading || state.reqToken > 0)) return
    if (state.projectId && state.projectId !== projectId) {
      modal.close()
      state.targets = []
      state.confirmDeleteId = null
      state.deletingId = null
    }
    state.projectId = projectId
    state.loading = true
    state.error = ''
    const reqToken = ++state.reqToken
    if (!skipInitialRender) renderAll()
    try {
      const fetchFn = getFetchFn?.()
      const list = await listProjectDevopsTargets(projectId, fetchFn ? { fetchFn } : {})
      if (isDestroyed() || reqToken !== state.reqToken || getProjectId() !== projectId) return
      state.targets = list
      state.loading = false
    } catch (err) {
      if (isDestroyed() || reqToken !== state.reqToken || getProjectId() !== projectId) return
      state.loading = false
      state.error = err?.message || '加载接入配置失败'
    }
    if (!isDestroyed() && getProjectId() === projectId) renderAll()
  }

  async function confirmDelete(target) {
    const pid = getProjectId()
    if (!pid || !target?.id || state.deletingId) return
    const reqToken = state.reqToken
    state.deletingId = target.id
    state.error = ''
    renderAll()
    try {
      const fetchFn = getFetchFn?.()
      await deleteProjectDevopsTarget(pid, target.id, fetchFn ? { fetchFn } : {})
      if (isDestroyed() || reqToken !== state.reqToken || getProjectId() !== pid) return
      state.deletingId = null
      state.confirmDeleteId = null
      state.targets = state.targets.filter((t) => t.id !== target.id)
    } catch (err) {
      if (isDestroyed() || reqToken !== state.reqToken || getProjectId() !== pid) return
      state.deletingId = null
      state.error = err?.message || '解绑接入配置失败'
    }
    if (!isDestroyed() && getProjectId() === pid) renderAll()
  }

  return {
    getTargets: () => state.targets,
    ensureLoaded() {
      const pid = getProjectId()
      if (pid && state.projectId !== pid) void load(pid, { skipInitialRender: true })
    },
    renderPanel() {
      return renderDevopsTargetsPanel({
        targets: state.targets,
        loading: state.loading,
        error: state.error,
        confirmDeleteId: state.confirmDeleteId,
        deletingId: state.deletingId,
        onOpenModal: (opts) => modal.open(opts),
        onRequestDeleteConfirm: (id) => { state.confirmDeleteId = id; renderAll() },
        onCancelDelete: () => { state.confirmDeleteId = null; renderAll() },
        onConfirmDelete: confirmDelete,
      })
    },
    onProjectChanged() {
      state.reqToken += 1
      modal.close()
      state.projectId = null
      state.targets = []
      state.loading = false
      state.error = ''
      state.confirmDeleteId = null
      state.deletingId = null
    },
    closeModalIfOpen() {
      if (modal.isOpen()) modal.close()
    },
    destroy() {
      state.reqToken += 1
      modal.destroy()
    },
  }
}

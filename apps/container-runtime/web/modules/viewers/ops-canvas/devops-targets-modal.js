// Persistent solid-porcelain modal for creating/editing encrypted DevOps target bindings.
// Mounts on document.body so incoming SSE canvas updates never clobber in-progress secret inputs.

import {
  DEVOPS_TARGET_KINDS,
  KIND_META,
  normalizeProtectedBranches,
  saveProjectDevopsTarget,
  validateAndBuildDevopsTargetPayload,
} from './devops-targets-api.js'
import { makeEl } from './probes-and-vendors.js'

function makeField({ id, label, type = 'text', value = '', placeholder = '', hint = '', required = false, multiline = false }) {
  const wrap = makeEl('label', 'mp-devops-field')
  wrap.appendChild(makeEl('span', 'mp-devops-field-label', required ? `${label} *` : label))
  const input = makeEl(multiline ? 'textarea' : 'input', multiline ? 'mp-devops-textarea' : 'mp-devops-input')
  input.id = id
  input.name = id
  if (!multiline) input.type = type
  else input.rows = 3
  input.value = String(value ?? '')
  input.placeholder = placeholder
  input.autocomplete = 'off'
  if (required) input.required = true
  wrap.appendChild(input)
  if (hint) wrap.appendChild(makeEl('span', 'mp-devops-field-hint', hint))
  return { wrap, input }
}

function makeSelectField({ id, label, value, options, hint = '' }) {
  const wrap = makeEl('label', 'mp-devops-field')
  wrap.appendChild(makeEl('span', 'mp-devops-field-label', label))
  const sel = makeEl('select', 'mp-devops-select')
  sel.id = id
  sel.name = id
  for (const opt of options) {
    const o = makeEl('option', '', opt.label)
    o.value = opt.value
    if (opt.value === value) o.selected = true
    sel.appendChild(o)
  }
  wrap.appendChild(sel)
  if (hint) wrap.appendChild(makeEl('span', 'mp-devops-field-hint', hint))
  return { wrap, select: sel }
}

function appendKindFields(form, activeKind, cfg, editingTarget, fields) {
  const secretPh = editingTarget?.hasSecret ? '留空保持已存密钥不变' : ''
  if (activeKind === 'git_repo') {
    form.appendChild(makeEl('div', 'mp-devops-safety-note', '安全护栏：分支保护始终锁定 main / master / production（禁止直推主分支），创建 PR 需人工审批确认。'))
    const repoF = makeField({ id: 'devops-repo-url', label: 'Git 仓库地址', value: cfg.repoUrl || '', placeholder: 'https://github.com/org/repo.git', required: true })
    const branchRow = makeEl('div', 'mp-devops-form-row')
    const defF = makeField({ id: 'devops-default-branch', label: '默认分支', value: cfg.defaultBranch || 'main', placeholder: 'main' })
    const prefF = makeField({ id: 'devops-branch-prefix', label: '工作分支前缀', value: cfg.workBranchPrefix || 'xgf/', placeholder: 'xgf/' })
    branchRow.append(defF.wrap, prefF.wrap)
    const protF = makeField({ id: 'devops-protected-branches', label: '受保护分支', value: normalizeProtectedBranches(cfg.protectedBranches).join(', '), hint: '始终包含 main、master、production' })
    const authF = makeSelectField({
      id: 'devops-git-auth',
      label: '认证方式',
      value: cfg.authKind || 'pat',
      options: [
        { value: 'pat', label: 'Personal Access Token (PAT)' },
        { value: 'ssh_key', label: 'SSH 部署私钥' },
        { value: 'none', label: '公开只读（无密钥）' },
      ],
    })
    const patRow = makeEl('div', 'mp-devops-form-row')
    const tokF = makeField({ id: 'devops-git-token', label: '访问 Token（只写加密）', type: 'password', placeholder: secretPh || 'ghp_... / pat_...' })
    const userF = makeField({ id: 'devops-git-user', label: 'Git 用户名（可选）', placeholder: 'x-access-token' })
    patRow.append(tokF.wrap, userF.wrap)
    const sshKeyF = makeField({ id: 'devops-git-ssh-key', label: 'SSH 私钥 PEM（认证选 SSH 时填）', multiline: true, placeholder: secretPh || '-----BEGIN OPENSSH PRIVATE KEY-----' })
    const sshPassF = makeField({ id: 'devops-git-ssh-pass', label: 'SSH 私钥口令（可选，只写加密）', type: 'password', placeholder: secretPh || '可选' })
    Object.assign(fields, {
      repoUrl: repoF.input, defaultBranch: defF.input, workBranchPrefix: prefF.input,
      protectedBranches: protF.input, authKind: authF.select,
      secretToken: tokF.input, secretUsername: userF.input, secretSshKey: sshKeyF.input, secretPassphrase: sshPassF.input,
    })
    form.append(repoF.wrap, branchRow, protF.wrap, authF.wrap, patRow, sshKeyF.wrap, sshPassF.wrap)
    return
  }

  if (activeKind === 'agentdeploy_app') {
    form.appendChild(makeEl('div', 'mp-devops-safety-note', '预览环境部署后自动刷新 Web 预览卡片；预发与生产环境变更严格要求人工审批单与回滚镜像。'))
    const provF = makeField({ id: 'devops-provider-url', label: '部署底座 API 地址', value: cfg.providerBaseUrl || 'https://api.agentrouter.top', placeholder: 'https://api.agentrouter.top', required: true })
    const appRow = makeEl('div', 'mp-devops-form-row')
    const appF = makeField({ id: 'devops-app-id', label: '应用 ID (appId)', value: cfg.appId || '', placeholder: 'app-preview-01', required: true })
    const scopeF = makeSelectField({
      id: 'devops-env-scope',
      label: '环境级别',
      value: cfg.environmentScope || 'preview',
      options: [
        { value: 'preview', label: '预览环境 (preview)' },
        { value: 'staging', label: '预发环境 (staging · 需审批)' },
        { value: 'production', label: '生产环境 (production · 需审批)' },
      ],
    })
    appRow.append(appF.wrap, scopeF.wrap)
    const prevF = makeField({ id: 'devops-preview-url', label: 'HTTPS 预览地址', value: cfg.previewUrl || '', placeholder: 'https://preview.example.com' })
    const netRow = makeEl('div', 'mp-devops-form-row')
    const portF = makeField({ id: 'devops-app-port', label: '服务端口', type: 'number', value: String(cfg.port || 3000) })
    const healthF = makeField({ id: 'devops-health-path', label: '健康检查路径', value: cfg.healthPath || '/healthz', placeholder: '/healthz' })
    netRow.append(portF.wrap, healthF.wrap)
    const regF = makeField({ id: 'devops-registry', label: '镜像仓库地址（可选）', value: cfg.registryAddress || '', placeholder: 'ghcr.io/org/app' })
    const keyF = makeField({ id: 'devops-api-key', label: '底座调用密钥 sk-（只写加密，不回显）', type: 'password', placeholder: secretPh || 'sk-...' })
    const regCredRow = makeEl('div', 'mp-devops-form-row')
    const regUserF = makeField({ id: 'devops-reg-user', label: '镜像仓库账号（可选）', placeholder: '留空不修改' })
    const regPassF = makeField({ id: 'devops-reg-pass', label: '镜像仓库密码（只写加密）', type: 'password', placeholder: secretPh || '留空不修改' })
    regCredRow.append(regUserF.wrap, regPassF.wrap)
    Object.assign(fields, {
      providerBaseUrl: provF.input, appId: appF.input, environmentScope: scopeF.select,
      previewUrl: prevF.input, port: portF.input, healthPath: healthF.input,
      registryAddress: regF.input, secretApiKey: keyF.input, secretRegUser: regUserF.input, secretRegPass: regPassF.input,
    })
    form.append(provF.wrap, appRow, prevF.wrap, netRow, regF.wrap, keyF.wrap, regCredRow)
    return
  }

  form.appendChild(makeEl('div', 'mp-devops-safety-note', '安全护栏：默认「只读优先 / 变更需审批」，需固定主机指纹（SHA256）防止中间人劫持，私钥仅加密存储。'))
  const hostRow = makeEl('div', 'mp-devops-form-row')
  const hostF = makeField({ id: 'devops-ssh-host', label: '主机地址', value: cfg.host || '', placeholder: 'build.example.com', required: true })
  const portF = makeField({ id: 'devops-ssh-port', label: 'SSH 端口', type: 'number', value: String(cfg.port || 22) })
  hostRow.append(hostF.wrap, portF.wrap)
  const userRow = makeEl('div', 'mp-devops-form-row')
  const userF = makeField({ id: 'devops-ssh-user', label: '登录用户', value: cfg.user || '', placeholder: 'deploy', required: true })
  const polF = makeSelectField({
    id: 'devops-ssh-policy',
    label: '执行安全策略',
    value: cfg.policyMode || 'approval_gated',
    options: [
      { value: 'read_only', label: '只读优先（仅允许巡检与读文件）' },
      { value: 'approval_gated', label: '变更需审批（写文件/命令需审批单）' },
      { value: 'trusted_operator', label: '受控开发机（隔离构建目录）' },
    ],
  })
  userRow.append(userF.wrap, polF.wrap)
  const rootF = makeField({ id: 'devops-ssh-root', label: '远端工作目录（绝对路径）', value: cfg.workspaceRoot || '', placeholder: '/home/deploy/workspace', required: true })
  const fpF = makeField({ id: 'devops-ssh-fp', label: '固定主机指纹（每行一条）', multiline: true, value: (cfg.pinnedFingerprints || []).join('\n'), placeholder: 'SHA256:...' })
  const khF = makeField({ id: 'devops-ssh-known-hosts', label: 'known_hosts 条目（可选，每行一条）', multiline: true, value: (cfg.knownHostsEntries || []).join('\n'), placeholder: 'build.example.com ssh-ed25519 AAAA...' })
  const authF = makeSelectField({
    id: 'devops-ssh-auth',
    label: 'SSH 认证方式',
    value: cfg.authKind || 'private_key',
    options: [
      { value: 'private_key', label: 'SSH 私钥（推荐）' },
      { value: 'password', label: '登录密码' },
      { value: 'agent', label: '远端 SSH Agent（无密钥）' },
    ],
  })
  const privF = makeField({ id: 'devops-ssh-privkey', label: 'SSH 私钥（只写加密，不回显）', multiline: true, placeholder: secretPh || '-----BEGIN OPENSSH PRIVATE KEY-----' })
  const passRow = makeEl('div', 'mp-devops-form-row')
  const phraseF = makeField({ id: 'devops-ssh-passphrase', label: '私钥口令（选私钥时可选）', type: 'password', placeholder: secretPh || '可选' })
  const passF = makeField({ id: 'devops-ssh-pass', label: '登录密码（选密码时填）', type: 'password', placeholder: secretPh || '可选' })
  passRow.append(phraseF.wrap, passF.wrap)
  Object.assign(fields, {
    host: hostF.input, port: portF.input, user: userF.input, policyMode: polF.select,
    workspaceRoot: rootF.input, pinnedFingerprints: fpF.input, knownHostsEntries: khF.input, authKind: authF.select,
    secretPrivateKey: privF.input, secretPassphrase: phraseF.input, secretPassword: passF.input,
  })
  form.append(hostRow, userRow, rootF.wrap, fpF.wrap, khF.wrap, authF.wrap, privF.wrap, passRow)
}

export function createDevopsTargetsModalController({ getProjectId, onSaved, fetchFn, getFetchFn } = {}) {
  let scrimEl = null
  let isOpen = false
  let activeKind = 'git_repo'
  let editingTarget = null
  let saving = false

  const onKeyDown = (e) => {
    if (isOpen && e?.key === 'Escape' && !saving) {
      e.preventDefault?.()
      close()
    }
  }

  function unmountDom() {
    if (scrimEl) {
      scrimEl.remove?.()
      if (scrimEl.parentNode) scrimEl.parentNode.removeChild(scrimEl)
      scrimEl = null
    }
    if (typeof window !== 'undefined') window.removeEventListener?.('keydown', onKeyDown)
  }

  function close() {
    isOpen = false
    saving = false
    editingTarget = null
    unmountDom()
  }

  function renderModal() {
    if (!isOpen || typeof document === 'undefined' || !document.body) return
    if (!scrimEl) {
      scrimEl = makeEl('div', 'mp-devops-modal-scrim')
      scrimEl.id = 'mp-devops-modal-scrim'
      scrimEl.addEventListener('click', (e) => {
        if (e?.target === scrimEl && !saving) close()
      })
      document.body.appendChild(scrimEl)
      if (typeof window !== 'undefined') window.addEventListener?.('keydown', onKeyDown)
    }

    const dialog = makeEl('section', 'mp-devops-modal')
    dialog.id = 'mp-devops-modal'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', editingTarget ? '编辑接入配置' : '新增接入配置')
    dialog.addEventListener('click', (e) => e?.stopPropagation?.())

    const header = makeEl('div', 'mp-devops-modal-head')
    header.appendChild(makeEl('h3', 'mp-devops-modal-title', editingTarget ? `编辑${KIND_META[activeKind].label}` : '新增接入配置'))
    const closeBtn = makeEl('button', 'mp-devops-modal-close', '×')
    closeBtn.type = 'button'
    closeBtn.id = 'btn-mp-devops-modal-close'
    closeBtn.setAttribute('aria-label', '关闭接入配置弹窗')
    closeBtn.addEventListener('click', () => { if (!saving) close() })
    header.appendChild(closeBtn)
    dialog.appendChild(header)

    if (!editingTarget) {
      const tabs = makeEl('div', 'mp-devops-kind-tabs')
      tabs.setAttribute('role', 'tablist')
      for (const k of DEVOPS_TARGET_KINDS) {
        const tab = makeEl('button', `mp-devops-kind-tab${activeKind === k ? ' is-active' : ''}`, KIND_META[k].label)
        tab.type = 'button'
        tab.dataset.kindTab = k
        tab.setAttribute('role', 'tab')
        tab.setAttribute('aria-selected', String(activeKind === k))
        tab.addEventListener('click', () => {
          if (activeKind !== k && !saving) {
            activeKind = k
            renderModal()
          }
        })
        tabs.appendChild(tab)
      }
      dialog.appendChild(tabs)
    }

    const form = makeEl('form', 'mp-devops-form')
    form.id = 'mp-devops-target-form'
    const cfg = editingTarget?.config || {}
    const fields = {}

    const labelF = makeField({
      id: 'devops-label',
      label: '接入名称',
      value: editingTarget?.label || '',
      placeholder: activeKind === 'git_repo' ? '例如：业务主仓库' : activeKind === 'agentdeploy_app' ? '例如：小工坊网页预览' : '例如：构建编译主机',
      required: true,
    })
    fields.label = labelF.input
    form.appendChild(labelF.wrap)
    appendKindFields(form, activeKind, cfg, editingTarget, fields)

    if (editingTarget?.hasSecret) {
      const clearRow = makeEl('label', 'mp-devops-checkbox-row')
      const cb = makeEl('input', '')
      cb.type = 'checkbox'
      cb.id = 'devops-clear-secret'
      fields.clearSecret = cb
      clearRow.append(
        cb,
        makeEl('span', '', `清除已存密钥${editingTarget.secretHint ? `（当前：${editingTarget.secretHint}）` : ''}`),
      )
      form.appendChild(clearRow)
    }

    const errSlot = makeEl('div', 'mp-devops-error-slot')
    const setError = (msg) => {
      errSlot.replaceChildren()
      if (!msg) return
      const errBanner = makeEl('div', 'mp-devops-error-banner', msg)
      errBanner.id = 'mp-devops-modal-error'
      errBanner.setAttribute('role', 'alert')
      errSlot.appendChild(errBanner)
    }

    const foot = makeEl('div', 'mp-devops-modal-foot')
    const cancelBtn = makeEl('button', 'ops-btn-subtle', '取消')
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', () => { if (!saving) close() })

    const submitBtn = makeEl('button', 'btn btn-primary mp-devops-submit-btn', '加密保存配置')
    submitBtn.type = 'submit'
    submitBtn.id = 'btn-mp-devops-submit'

    const setSaving = (next) => {
      saving = next
      closeBtn.disabled = next
      cancelBtn.disabled = next
      submitBtn.disabled = next
      submitBtn.textContent = next ? '保存中…' : '加密保存配置'
    }

    foot.append(cancelBtn, submitBtn)
    form.append(errSlot, foot)

    form.addEventListener('submit', async (e) => {
      e?.preventDefault?.()
      if (saving) return
      const projectId = getProjectId?.()
      if (!projectId) {
        setError('当前未选中工程，无法保存接入配置')
        return
      }
      const validated = validateAndBuildDevopsTargetPayload(activeKind, fields, editingTarget)
      if (validated.error) {
        setError(validated.error)
        return
      }
      setError('')
      setSaving(true)
      try {
        const activeFetch = getFetchFn?.() || fetchFn
        const res = await saveProjectDevopsTarget(projectId, validated.payload, {
          targetId: validated.targetId,
          ...(activeFetch ? { fetchFn: activeFetch } : {}),
        })
        setSaving(false)
        close()
        onSaved?.(res?.target || null)
      } catch (err) {
        setSaving(false)
        setError(err?.message || '保存接入配置失败，请检查字段后重试')
      }
    })

    dialog.appendChild(form)
    scrimEl.replaceChildren(dialog)
  }

  return {
    open({ kind = 'git_repo', target = null } = {}) {
      editingTarget = target || null
      activeKind = target?.kind || (DEVOPS_TARGET_KINDS.includes(kind) ? kind : 'git_repo')
      saving = false
      isOpen = true
      renderModal()
    },
    close,
    isOpen: () => isOpen,
    destroy: close,
  }
}

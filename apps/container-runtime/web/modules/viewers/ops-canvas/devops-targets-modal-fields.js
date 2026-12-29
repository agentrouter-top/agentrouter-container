// Pure-DOM form field builders for the DevOps target binding modal (git_repo / agentdeploy_app / ssh_host).

import { normalizeProtectedBranches } from './devops-targets-api.js'
import { makeEl } from './probes-and-vendors.js'

export function makeModalField({ id, label, type = 'text', value = '', placeholder = '', hint = '', required = false, multiline = false }) {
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

export function appendDevopsTargetKindFields(form, activeKind, cfg, editingTarget, fields) {
  const secretPh = editingTarget?.hasSecret ? '留空保持已存密钥不变' : ''
  if (activeKind === 'git_repo') {
    form.appendChild(makeEl('div', 'mp-devops-safety-note', '安全护栏：分支保护始终锁定 main / master / production（禁止直推主分支），创建 PR 需人工审批确认。'))
    const repoF = makeModalField({ id: 'devops-repo-url', label: 'Git 仓库地址', value: cfg.repoUrl || '', placeholder: 'https://github.com/org/repo.git', required: true })
    const branchRow = makeEl('div', 'mp-devops-form-row')
    const defF = makeModalField({ id: 'devops-default-branch', label: '默认分支', value: cfg.defaultBranch || 'main', placeholder: 'main' })
    const prefF = makeModalField({ id: 'devops-branch-prefix', label: '工作分支前缀', value: cfg.workBranchPrefix || 'xgf/', placeholder: 'xgf/' })
    branchRow.append(defF.wrap, prefF.wrap)
    const protF = makeModalField({ id: 'devops-protected-branches', label: '受保护分支', value: normalizeProtectedBranches(cfg.protectedBranches).join(', '), hint: '始终包含 main、master、production' })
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
    const tokF = makeModalField({ id: 'devops-git-token', label: '访问 Token（只写加密）', type: 'password', placeholder: secretPh || 'ghp_... / pat_...' })
    const userF = makeModalField({ id: 'devops-git-user', label: 'Git 用户名（可选）', placeholder: 'x-access-token' })
    patRow.append(tokF.wrap, userF.wrap)
    const sshKeyF = makeModalField({ id: 'devops-git-ssh-key', label: 'SSH 私钥 PEM（认证选 SSH 时填）', multiline: true, placeholder: secretPh || '-----BEGIN OPENSSH PRIVATE KEY-----' })
    const sshPassF = makeModalField({ id: 'devops-git-ssh-pass', label: 'SSH 私钥口令（可选，只写加密）', type: 'password', placeholder: secretPh || '可选' })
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
    const provF = makeModalField({ id: 'devops-provider-url', label: '部署底座 API 地址', value: cfg.providerBaseUrl || 'https://api.agentrouter.top', placeholder: 'https://api.agentrouter.top', required: true })
    const appRow = makeEl('div', 'mp-devops-form-row')
    const appF = makeModalField({ id: 'devops-app-id', label: '应用 ID (appId)', value: cfg.appId || '', placeholder: 'app-preview-01', required: true })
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
    const prevF = makeModalField({ id: 'devops-preview-url', label: 'HTTPS 预览地址', value: cfg.previewUrl || '', placeholder: 'https://preview.example.com' })
    const netRow = makeEl('div', 'mp-devops-form-row')
    const portF = makeModalField({ id: 'devops-app-port', label: '服务端口', type: 'number', value: String(cfg.port || 3000) })
    const healthF = makeModalField({ id: 'devops-health-path', label: '健康检查路径', value: cfg.healthPath || '/healthz', placeholder: '/healthz' })
    netRow.append(portF.wrap, healthF.wrap)
    const regF = makeModalField({ id: 'devops-registry', label: '镜像仓库地址（可选）', value: cfg.registryAddress || '', placeholder: 'ghcr.io/org/app' })
    const keyF = makeModalField({ id: 'devops-api-key', label: '底座调用密钥 sk-（只写加密，不回显）', type: 'password', placeholder: secretPh || 'sk-...' })
    const regCredRow = makeEl('div', 'mp-devops-form-row')
    const regUserF = makeModalField({ id: 'devops-reg-user', label: '镜像仓库账号（可选）', placeholder: '留空不修改' })
    const regPassF = makeModalField({ id: 'devops-reg-pass', label: '镜像仓库密码（只写加密）', type: 'password', placeholder: secretPh || '留空不修改' })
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
  const hostF = makeModalField({ id: 'devops-ssh-host', label: '主机地址', value: cfg.host || '', placeholder: 'build.example.com', required: true })
  const portF = makeModalField({ id: 'devops-ssh-port', label: 'SSH 端口', type: 'number', value: String(cfg.port || 22) })
  hostRow.append(hostF.wrap, portF.wrap)
  const userRow = makeEl('div', 'mp-devops-form-row')
  const userF = makeModalField({ id: 'devops-ssh-user', label: '登录用户', value: cfg.user || '', placeholder: 'deploy', required: true })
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
  const rootF = makeModalField({ id: 'devops-ssh-root', label: '远端工作目录（绝对路径）', value: cfg.workspaceRoot || '', placeholder: '/home/deploy/workspace', required: true })
  const fpF = makeModalField({ id: 'devops-ssh-fp', label: '固定主机指纹（每行一条）', multiline: true, value: (cfg.pinnedFingerprints || []).join('\n'), placeholder: 'SHA256:...' })
  const khF = makeModalField({ id: 'devops-ssh-known-hosts', label: 'known_hosts 条目（可选，每行一条）', multiline: true, value: (cfg.knownHostsEntries || []).join('\n'), placeholder: 'build.example.com ssh-ed25519 AAAA...' })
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
  const privF = makeModalField({ id: 'devops-ssh-privkey', label: 'SSH 私钥（只写加密，不回显）', multiline: true, placeholder: secretPh || '-----BEGIN OPENSSH PRIVATE KEY-----' })
  const passRow = makeEl('div', 'mp-devops-form-row')
  const phraseF = makeModalField({ id: 'devops-ssh-passphrase', label: '私钥口令（选私钥时可选）', type: 'password', placeholder: secretPh || '可选' })
  const passF = makeModalField({ id: 'devops-ssh-pass', label: '登录密码（选密码时填）', type: 'password', placeholder: secretPh || '可选' })
  passRow.append(phraseF.wrap, passF.wrap)
  Object.assign(fields, {
    host: hostF.input, port: portF.input, user: userF.input, policyMode: polF.select,
    workspaceRoot: rootF.input, pinnedFingerprints: fpF.input, knownHostsEntries: khF.input, authKind: authF.select,
    secretPrivateKey: privF.input, secretPassphrase: phraseF.input, secretPassword: passF.input,
  })
  form.append(hostRow, userRow, rootF.wrap, fpF.wrap, khF.wrap, authF.wrap, privF.wrap, passRow)
}

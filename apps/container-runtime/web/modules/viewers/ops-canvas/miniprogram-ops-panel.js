// 「小工坊」 Multi-Target DevOps Canvas Panels (Web/H5 + Mini-Program + Mini-Game + Server Ops; pure DOM via makeEl).

import { formatFullTime, formatTime } from '../../state.js'
import { buildWebPreviewsFromTargets } from './devops-targets-api.js'
import { renderDevopsStatusChips } from './devops-targets-panel.js'
import { isMiniprogramDevopsMode, normalizeMiniprogramOpsData, sanitizeSafePreviewUrl } from './miniprogram-ops-normalize.js'
import { makeEl } from './probes-and-vendors.js'
import { buildStateFlowEl } from './signal-panel.js'

export { isMiniprogramDevopsMode, normalizeMiniprogramOpsData, sanitizeSafePreviewUrl }

export function openPlatformFeedbackModal(source = 'miniprogram_ops') {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  const detail = { source }
  window.dispatchEvent(
    typeof CustomEvent === 'function'
      ? new CustomEvent('xuzhang:open-comms-modal', { detail })
      : { type: 'xuzhang:open-comms-modal', detail },
  )
}

const STUDIO_TARGETS = ['网页 / H5', '微信小程序', '微信小游戏', '服务器运维']

export function renderMiniprogramHeaderBar(data, devopsTargets = []) {
  const bar = makeEl('section', 'ops-security-bar mp-ops-header-bar')
  bar.id = 'mp-ops-header'
  bar.setAttribute('aria-label', '小工坊多端研发与服务器运维安全边界')
  const left = makeEl('div', 'mp-ops-header-left')
  left.appendChild(makeEl('div', 'mp-ops-header-title', data.miniprogramOps.title))

  const targets = makeEl('div', 'mp-target-badges')
  for (const label of STUDIO_TARGETS) targets.appendChild(makeEl('span', 'mp-target-pill', label))
  left.appendChild(targets)

  const badges = makeEl('div', 'ops-security-badges')
  badges.append(
    makeEl('span', 'ops-badge mp-badge-readonly', '只读巡检随时可用'),
    makeEl('span', `ops-badge ops-badge-delegation level-${data.security.delegationLevel}`, '变更需人工审批'),
  )
  if (data.security.zeroSecretIsolated) badges.appendChild(makeEl('span', 'ops-badge ops-badge-secret', '零密钥隔离'))
  left.appendChild(badges)
  const statusChips = renderDevopsStatusChips(devopsTargets, { compact: true })
  if (statusChips.childNodes.length > 0) left.appendChild(statusChips)

  const right = makeEl('div', 'mp-ops-header-right')
  const fbBtn = makeEl('button', 'ops-btn-subtle mp-feedback-btn', '平台联络与反馈')
  fbBtn.type = 'button'
  fbBtn.id = 'btn-mp-platform-feedback'
  fbBtn.dataset.testid = 'btn-platform-feedback'
  fbBtn.addEventListener('click', () => openPlatformFeedbackModal('miniprogram_ops_header'))
  right.append(buildStateFlowEl(data), fbBtn)
  bar.append(left, right)
  return bar
}

export function renderWebPreviewsCard(data, devopsTargets = []) {
  const previews = buildWebPreviewsFromTargets(devopsTargets, data.miniprogramOps.webPreviews || [])
  const card = makeEl('section', 'ops-panel mp-web-preview-card')
  card.id = 'mp-web-preview-card'
  const head = makeEl('div', 'ops-panel-head is-wrap')
  head.append(
    makeEl('h3', 'ops-panel-title', 'Web / H5 实时预览'),
    makeEl('span', `ops-badge ${previews.length > 0 ? 'mp-badge-ready' : 'mp-badge-muted'}`, previews.length > 0 ? `${previews.length} 个入口` : '待发布'),
  )
  card.appendChild(head)

  if (previews.length === 0) {
    card.appendChild(makeEl('p', 'ops-panel-sub', '尚未发布 Web / H5 预览入口。完成页面构建并部署至客户 HTTPS 预览地址后，可在此一键新标签页打开核验（仅允许安全 HTTPS 链接）。'))
    return card
  }

  const list = makeEl('div', 'mp-web-preview-list')
  for (const item of previews) {
    const row = makeEl('div', 'mp-web-preview-item')
    const info = makeEl('div', 'mp-web-preview-info')
    const top = makeEl('div', 'mp-ops-pill-row')
    top.append(
      makeEl('strong', 'mp-health-host-name', item.label),
      makeEl('span', 'ops-meta-pill', item.targetLabel),
      makeEl('span', `mp-status-pill ${item.statusCls}`, item.statusLabel),
    )
    if (item.version) top.appendChild(makeEl('span', 'ops-meta-pill', item.version))
    info.appendChild(top)
    const meta = [item.url, item.updatedAt ? (formatFullTime(item.updatedAt) || formatTime(item.updatedAt) || item.updatedAt) : ''].filter(Boolean).join(' · ')
    info.appendChild(makeEl('div', 'mp-web-preview-url', meta))

    const openLink = makeEl('a', 'ops-btn-subtle mp-web-open-link', '新标签页打开')
    openLink.href = item.url
    openLink.target = '_blank'
    openLink.rel = 'noopener noreferrer'
    row.append(info, openLink)
    list.appendChild(row)
  }
  card.appendChild(list)
  return card
}

export function renderPreviewQrCard(data, getCurrentCtx) {
  const qr = data.miniprogramOps.previewQr
  const card = makeEl('section', 'ops-panel mp-ops-qr-card')
  card.id = 'mp-preview-qr-card'
  const head = makeEl('div', 'ops-panel-head is-wrap')
  const titleGroup = makeEl('div', 'mp-ops-pill-row')
  titleGroup.append(
    makeEl('h3', 'ops-panel-title', `${qr.projectTypeLabel}体验版二维码`),
    makeEl('span', `ops-badge mp-qr-type-pill ${qr.projectType === 'miniGame' ? 'is-minigame' : 'is-miniprogram'}`, qr.projectTypeLabel),
  )
  head.append(titleGroup, makeEl('span', `ops-badge ${qr.available ? 'mp-badge-ready' : 'mp-badge-muted'}`, qr.available ? `${qr.version} · 可扫码` : '待生成'))
  card.appendChild(head)

  if (!qr.available) {
    card.appendChild(makeEl('p', 'ops-panel-sub', `尚未生成${qr.projectTypeLabel}预览二维码。绑定客户 AppID 与本地上传密钥后（密钥不进入工作区），在对话中说「生成体验版预览」即可在此扫码真机体验。`))
    const checklist = qr.setupChecklist.length > 0 ? qr.setupChecklist : [
      '准备微信小程序或微信小游戏 AppID（支持原生 WXML / uni-app / Taro / 小游戏）',
      '在服务端安全配置代码上传私钥路径与 IP 白名单',
      '触发体验版构建后自动输出预览二维码并可一键下载',
    ]
    const ul = makeEl('ul', 'mp-ops-checklist')
    for (const step of checklist) ul.appendChild(makeEl('li', '', step))
    card.appendChild(ul)
    return card
  }

  const ctx = getCurrentCtx?.() || {}
  const dlUrl = typeof ctx.getDownloadUrl === 'function' ? ctx.getDownloadUrl(qr.fileId) : ''
  const body = makeEl('div', 'mp-ops-qr-body')
  const frame = makeEl('div', 'mp-ops-qr-frame')
  const img = makeEl('img', 'mp-ops-qr-img')
  img.src = dlUrl; img.alt = `${qr.filename || qr.projectTypeLabel} 预览二维码`; img.loading = 'lazy'
  frame.appendChild(img)

  const info = makeEl('div', 'mp-ops-qr-info')
  const pills = makeEl('div', 'mp-ops-pill-row')
  pills.appendChild(makeEl('span', 'ops-meta-pill', qr.projectTypeLabel))
  if (qr.version) pills.appendChild(makeEl('span', 'ops-meta-pill', `版本 ${qr.version}`))
  if (qr.framework && qr.framework !== qr.projectTypeLabel) pills.appendChild(makeEl('span', 'ops-meta-pill', qr.framework))
  if (qr.generatedAt) pills.appendChild(makeEl('span', 'ops-meta-pill', formatFullTime(qr.generatedAt) || formatTime(qr.generatedAt) || qr.generatedAt))
  info.append(pills, makeEl('p', 'mp-ops-qr-desc', qr.desc))

  const actions = makeEl('div', 'mp-ops-qr-actions')
  const viewBtn = makeEl('button', 'ops-btn-subtle', '查看大图')
  viewBtn.type = 'button'; viewBtn.id = 'btn-mp-qr-open'
  viewBtn.addEventListener('click', () => { const c = getCurrentCtx?.(); if (c?.openFile && qr.fileId) void c.openFile(qr.fileId) })
  actions.appendChild(viewBtn)
  if (dlUrl) {
    const dlLink = makeEl('a', 'ops-btn-subtle mp-ops-qr-dl', '下载二维码')
    dlLink.id = 'btn-mp-qr-download'; dlLink.href = dlUrl; dlLink.target = '_blank'; dlLink.rel = 'noopener noreferrer'
    dlLink.setAttribute('download', qr.filename || 'mp-preview-qr.png')
    actions.appendChild(dlLink)
  }
  info.appendChild(actions); body.append(frame, info); card.appendChild(body)
  return card
}

export function renderServerHealthGrid(data) {
  const hosts = data.miniprogramOps.serverHealth
  const panel = makeEl('section', 'ops-panel mp-ops-health-panel')
  panel.id = 'mp-server-health-grid'
  const head = makeEl('div', 'ops-panel-head is-wrap')
  head.append(makeEl('h3', 'ops-panel-title', '客户服务器健康状态'), makeEl('span', 'ops-meta-pill', hosts.length > 0 ? `共 ${hosts.length} 台节点` : '只读巡检'))
  panel.appendChild(head)

  if (hosts.length === 0) {
    panel.appendChild(makeEl('div', 'ops-empty-muted', '暂无巡检快照。完善 working/ops/targets.example.json 节点信息后，随时可让助手执行只读健康巡检（无需审批）。'))
    return panel
  }

  const grid = makeEl('div', 'mp-health-cards')
  for (const h of hosts) {
    const item = makeEl('article', `mp-health-card ${h.statusCls}`)
    const top = makeEl('div', 'mp-health-card-head')
    const titleWrap = makeEl('div', 'mp-health-host-wrap')
    titleWrap.appendChild(makeEl('strong', 'mp-health-host-name', h.name))
    if (h.host && h.host !== h.name) titleWrap.appendChild(makeEl('code', 'mp-health-host-addr', h.host))
    top.append(titleWrap, makeEl('span', `mp-status-pill ${h.statusCls}`, h.statusLabel))
    item.appendChild(top)

    const metrics = makeEl('div', 'mp-health-metrics')
    const pushM = (label, val) => {
      if (!val) return
      const cell = makeEl('div', 'mp-metric-cell')
      cell.append(makeEl('span', 'ops-meta-label', label), makeEl('span', 'mp-metric-val', String(val)))
      metrics.appendChild(cell)
    }
    pushM('运行时长', h.uptime); pushM('CPU', h.cpu); pushM('内存', h.memory); pushM('磁盘', h.disk)
    if (h.httpStatus != null) pushM('HTTP 探活', `${h.httpStatus}${h.httpLatencyMs != null ? ` · ${h.httpLatencyMs}ms` : ''}`)
    if (h.tlsExpiryDays != null) pushM('TLS 证书剩余', `${h.tlsExpiryDays} 天`)
    if (metrics.childNodes.length > 0) item.appendChild(metrics)

    if (h.services.length > 0) {
      const svcRow = makeEl('div', 'mp-service-badges')
      for (const s of h.services) svcRow.appendChild(makeEl('span', `mp-svc-pill ${s.healthy ? 'tone-healthy' : 'tone-down'}`, `${s.name} · ${s.status}`))
      item.appendChild(svcRow)
    }
    if (h.checkedAt) item.appendChild(makeEl('div', 'mp-health-foot', `巡检时间：${formatFullTime(h.checkedAt) || formatTime(h.checkedAt) || h.checkedAt}`))
    grid.appendChild(item)
  }
  panel.appendChild(grid)
  return panel
}

export function renderDeployReceiptsPanel(data) {
  const receipts = data.miniprogramOps.receipts
  const panel = makeEl('section', 'ops-panel mp-ops-receipts-panel')
  panel.id = 'mp-deploy-receipts'
  const head = makeEl('div', 'ops-panel-head is-wrap')
  head.append(makeEl('h3', 'ops-panel-title', '近期发布与运维留痕回执'), makeEl('span', 'ops-meta-pill', `${receipts.length} 条记录`))
  panel.appendChild(head)

  if (receipts.length === 0) {
    panel.appendChild(makeEl('div', 'ops-empty-muted', '暂无正式上传、发布或回滚执行回执。经审批放行的变更操作将自动脱敏归档于此。'))
    return panel
  }

  const list = makeEl('div', 'mp-receipt-list')
  for (const r of receipts) {
    const row = makeEl('div', 'mp-receipt-item')
    const top = makeEl('div', 'mp-receipt-top')
    top.append(makeEl('span', 'mp-receipt-kind', r.kindLabel), makeEl('span', `mp-status-pill ${r.statusCls}`, r.statusLabel))
    if (r.target) top.appendChild(makeEl('code', 'ops-tl-code', r.target))
    if (r.version) top.appendChild(makeEl('span', 'ops-meta-pill', r.version))
    if (r.executedAt) top.appendChild(makeEl('span', 'ops-tl-time', formatFullTime(r.executedAt) || formatTime(r.executedAt) || r.executedAt))
    row.appendChild(top)
    if (r.summary) row.appendChild(makeEl('p', 'mp-receipt-summary', r.summary))
    const metaParts = []
    if (r.approvalCardId) metaParts.push(`审批单 ${r.approvalCardId}`)
    if (r.operatorName) metaParts.push(`审批/执行 ${r.operatorName}`)
    if (r.preHealth || r.postHealth) metaParts.push(`健康校验 ${r.preHealth || '-'} → ${r.postHealth || '-'}`)
    if (r.rollbackNote) metaParts.push(`回滚方案 ${r.rollbackNote}`)
    if (metaParts.length > 0) row.appendChild(makeEl('div', 'mp-receipt-meta', metaParts.join(' · ')))
    list.appendChild(row)
  }
  panel.appendChild(list)
  return panel
}

export function renderMiniprogramCanvasContent(
  data,
  { getCurrentCtx, planGrid, approvalPanel, devopsTargetsPanel = null, devopsTargets = [] },
) {
  const topGrid = makeEl('div', 'mp-ops-top-grid')
  topGrid.append(renderWebPreviewsCard(data, devopsTargets), renderPreviewQrCard(data, getCurrentCtx))
  return [
    renderMiniprogramHeaderBar(data, devopsTargets),
    ...(devopsTargetsPanel ? [devopsTargetsPanel] : []),
    topGrid,
    renderServerHealthGrid(data),
    planGrid,
    approvalPanel,
    renderDeployReceiptsPanel(data),
  ]
}

// Mini-Program Dev + Customer-Server Ops Canvas Panels (pure DOM via makeEl, zero HTML strings).

import { formatFullTime, formatTime } from '../../state.js'
import { makeEl } from './probes-and-vendors.js'
import { buildStateFlowEl } from './signal-panel.js'

const FRAMEWORK_LABELS = { native: '原生 WXML', 'uni-app': 'uni-app', uniapp: 'uni-app', taro: 'Taro' }
const HEALTH_META = {
  healthy: { label: '运行正常', cls: 'tone-healthy' }, ok: { label: '运行正常', cls: 'tone-healthy' },
  degraded: { label: '性能告警', cls: 'tone-degraded' }, warn: { label: '性能告警', cls: 'tone-degraded' },
  down: { label: '服务异常', cls: 'tone-down' }, error: { label: '服务异常', cls: 'tone-down' },
  unknown: { label: '待巡检', cls: 'tone-unknown' },
}
const RECEIPT_KIND_LABELS = {
  upload: '小程序提审上传', mp_upload: '小程序提审上传', deploy: '服务发布',
  restart: '服务重启', rollback: '版本回滚', execute: '受控运维执行',
}
const RECEIPT_STATUS_META = {
  succeeded: { label: '执行成功', cls: 'tone-healthy' }, success: { label: '执行成功', cls: 'tone-healthy' },
  ok: { label: '执行成功', cls: 'tone-healthy' }, rolled_back: { label: '已回滚恢复', cls: 'tone-degraded' },
  blocked: { label: '门禁拦截', cls: 'tone-degraded' }, failed: { label: '执行失败', cls: 'tone-down' },
  error: { label: '执行失败', cls: 'tone-down' },
}
const QR_FILE_RE = /(?:preview|qrcode|qr[-_]?code|mp[-_]?preview|miniprogram.*qr).*\.(?:png|jpg|jpeg|webp|svg)$/i
const IMG_FILE_RE = /\.(?:png|jpg|jpeg|webp|svg)$/i

export function isMiniprogramDevopsMode(definition = {}, artifact = {}) {
  return (
    String(definition?.id || '').trim() === 'miniprogram-devops-v1' ||
    String(definition?.metadata?.recipeFamily || '').trim() === 'miniprogram_devops' ||
    String(artifact?.recipeFamily || '').trim() === 'miniprogram_devops'
  )
}

function findQrFile(files, rawQr) {
  const list = Array.isArray(files) ? files.filter(Boolean) : []
  if (rawQr?.fileId) {
    const byId = list.find((f) => String(f.id) === String(rawQr.fileId))
    if (byId) return byId
  }
  if (rawQr?.filename || rawQr?.path) {
    const want = String(rawQr.path || rawQr.filename).toLowerCase()
    const byName = list.find((f) => {
      const fn = String(f.filename || '').toLowerCase(), fp = String(f.path || '').toLowerCase()
      return fn === want || fp === want || fp.endsWith(`/${want}`)
    })
    if (byName) return byName
  }
  const scored = list
    .filter((f) => QR_FILE_RE.test(String(f.filename || f.path || '')) || (f.area === 'deliverables' && /qr/i.test(String(f.filename || '')) && IMG_FILE_RE.test(String(f.filename || ''))))
    .sort((a, b) => {
      const d = (b.area === 'deliverables' ? 1 : 0) - (a.area === 'deliverables' ? 1 : 0)
      return d !== 0 ? d : String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
    })
  return scored[0] || null
}

function normalizeHostEntry(raw, idx) {
  if (!raw || typeof raw !== 'object') return null
  const rawStatus = String(raw.status || (raw.healthy === true ? 'healthy' : raw.healthy === false ? 'down' : 'unknown')).toLowerCase()
  const meta = HEALTH_META[rawStatus] || HEALTH_META.unknown
  const rawServices = Array.isArray(raw.services) ? raw.services : Array.isArray(raw.units) ? raw.units : Array.isArray(raw.containers) ? raw.containers : []
  const services = rawServices.map((item) => {
    if (typeof item === 'string') return { name: item, status: 'active', healthy: true }
    if (!item || typeof item !== 'object') return null
    const st = String(item.status || item.state || 'active').toLowerCase()
    const ok = typeof item.healthy === 'boolean' ? item.healthy : /^(up|running|active|healthy|ok)/i.test(st)
    return { name: String(item.name || item.unit || item.service || 'service'), status: st, healthy: ok }
  }).filter(Boolean)
  const tlsDays = raw.tlsExpiryDays ?? raw.tlsCertDaysLeft ?? raw.tls?.daysRemaining ?? null
  const httpCode = raw.httpStatus ?? raw.httpHealth?.status ?? raw.httpHealth?.statusCode ?? null
  const httpMs = raw.httpLatencyMs ?? raw.httpHealth?.latencyMs ?? null
  return {
    name: String(raw.name || raw.label || raw.host || `服务器 #${idx + 1}`),
    host: String(raw.host || raw.hostname || ''), env: String(raw.env || raw.role || ''),
    status: rawStatus, statusLabel: meta.label, statusCls: meta.cls,
    uptime: String(raw.uptime || ''),
    cpu: raw.cpu ?? (raw.cpuPct != null ? `${raw.cpuPct}%` : ''),
    memory: raw.memory ?? (raw.memPct != null ? `${raw.memPct}%` : ''),
    disk: raw.disk ?? (raw.diskPct != null ? `${raw.diskPct}%` : ''),
    services,
    tlsExpiryDays: typeof tlsDays === 'number' && Number.isFinite(tlsDays) ? tlsDays : null,
    httpStatus: httpCode != null ? Number(httpCode) : null,
    httpLatencyMs: httpMs != null && Number.isFinite(Number(httpMs)) ? Math.round(Number(httpMs)) : null,
    checkedAt: String(raw.checkedAt || raw.inspectedAt || raw.updatedAt || ''),
  }
}

function normalizeReceipt(raw, fallbackKind = 'execute', fallbackTime = '') {
  if (!raw || typeof raw !== 'object') return null
  const kind = String(raw.kind || raw.action || fallbackKind).toLowerCase()
  const status = String(raw.status || (raw.ok === false ? 'failed' : 'succeeded')).toLowerCase()
  const stMeta = RECEIPT_STATUS_META[status] || RECEIPT_STATUS_META.succeeded
  return {
    id: String(raw.receiptId || raw.id || `${kind}:${raw.target || raw.version || ''}:${raw.executedAt || fallbackTime}`),
    kind, kindLabel: RECEIPT_KIND_LABELS[kind] || String(raw.kindLabel || raw.action || '运维执行'),
    status, statusLabel: stMeta.label, statusCls: stMeta.cls,
    target: String(raw.target || raw.service || raw.host || raw.appName || ''),
    version: String(raw.version || ''), summary: String(raw.summary || raw.desc || raw.note || ''),
    approvalCardId: String(raw.approvalCardId || raw.cardId || ''),
    rollbackNote: String(raw.rollbackNote || raw.rollbackCommand || ''),
    preHealth: String(raw.preHealth || raw.preCheck || ''), postHealth: String(raw.postHealth || raw.postCheck || ''),
    operatorName: String(raw.operatorName || raw.actor || ''),
    executedAt: String(raw.executedAt || raw.createdAt || raw.timestamp || fallbackTime || ''),
  }
}

export function normalizeMiniprogramOpsData({ artifact = {}, files = [], events = [], definition = {} } = {}) {
  const safeEvents = Array.isArray(events) ? events : []
  const rawQr = artifact.previewQr || artifact.miniprogramPreview || null
  const qrFile = findQrFile(files, rawQr)
  const rawFw = String(rawQr?.framework || artifact.framework || '').trim().toLowerCase()
  const previewQr = (rawQr || qrFile) ? {
    available: Boolean(qrFile?.id || rawQr?.fileId),
    fileId: String(qrFile?.id || rawQr?.fileId || ''),
    filename: String(qrFile?.filename || rawQr?.filename || 'mp-preview-qr.png'),
    version: String(rawQr?.version || '体验版'),
    framework: FRAMEWORK_LABELS[rawFw] || String(rawQr?.framework || '微信小程序'),
    desc: String(rawQr?.desc || rawQr?.summary || '微信扫码即可真机体验最新研发版本'),
    generatedAt: String(rawQr?.generatedAt || rawQr?.updatedAt || qrFile?.updatedAt || ''),
    setupChecklist: Array.isArray(rawQr?.setupChecklist) ? rawQr.setupChecklist.map(String) : [],
  } : { available: false, fileId: '', filename: '', version: '', framework: FRAMEWORK_LABELS[rawFw] || '原生 / uni-app / Taro', desc: '', generatedAt: '', setupChecklist: [] }

  let rawHosts = artifact.serverHealth || artifact.hosts || []
  if (!Array.isArray(rawHosts)) rawHosts = Array.isArray(rawHosts?.hosts) ? rawHosts.hosts : (rawHosts && typeof rawHosts === 'object' ? [rawHosts] : [])
  if (rawHosts.length === 0) {
    const snap = [...safeEvents].reverse().find((e) => e?.payload?.meta?.opsInspectSnapshot)?.payload?.meta?.opsInspectSnapshot
    rawHosts = Array.isArray(snap) ? snap : snap ? [snap] : []
  }
  const serverHealth = rawHosts.map(normalizeHostEntry).filter(Boolean)

  const receiptMap = new Map()
  const pushReceipt = (item) => { if (item && !receiptMap.has(item.id)) receiptMap.set(item.id, item) }
  const artReceipts = Array.isArray(artifact.deployReceipts) ? artifact.deployReceipts : Array.isArray(artifact.receipts) ? artifact.receipts : []
  for (const r of artReceipts) pushReceipt(normalizeReceipt(r))
  for (const evt of safeEvents) {
    const meta = evt?.payload?.meta
    if (meta?.opsReceipt) pushReceipt(normalizeReceipt(meta.opsReceipt, 'execute', evt.createdAt))
    if (meta?.mpUploadReceipt) pushReceipt(normalizeReceipt(meta.mpUploadReceipt, 'upload', evt.createdAt))
  }
  const receipts = Array.from(receiptMap.values()).sort((a, b) => String(b.executedAt || '').localeCompare(String(a.executedAt || '')))

  return {
    title: String(definition?.name || '小程序研发与服务器运维工作台'),
    subtitle: String(definition?.branding?.subtitle || '只读巡检随时可用 · 体验版二维码即时扫码 · 发布与变更需人工审批'),
    previewQr, serverHealth, receipts,
  }
}

export function renderMiniprogramHeaderBar(data) {
  const bar = makeEl('section', 'ops-security-bar mp-ops-header-bar')
  bar.id = 'mp-ops-header'
  bar.setAttribute('aria-label', '小程序研发与服务器运维安全边界')
  const left = makeEl('div', 'mp-ops-header-left')
  left.appendChild(makeEl('div', 'mp-ops-header-title', data.miniprogramOps.title))
  const badges = makeEl('div', 'ops-security-badges')
  badges.append(
    makeEl('span', 'ops-badge mp-badge-readonly', '只读巡检随时可用'),
    makeEl('span', `ops-badge ops-badge-delegation level-${data.security.delegationLevel}`, '变更需人工审批'),
  )
  if (data.security.zeroSecretIsolated) badges.appendChild(makeEl('span', 'ops-badge ops-badge-secret', '零密钥隔离'))
  left.appendChild(badges)
  bar.append(left, buildStateFlowEl(data))
  return bar
}

export function renderPreviewQrCard(data, getCurrentCtx) {
  const qr = data.miniprogramOps.previewQr
  const card = makeEl('section', 'ops-panel mp-ops-qr-card')
  card.id = 'mp-preview-qr-card'
  const head = makeEl('div', 'ops-panel-head is-wrap')
  head.append(makeEl('h3', 'ops-panel-title', '小程序体验版二维码'), makeEl('span', `ops-badge ${qr.available ? 'mp-badge-ready' : 'mp-badge-muted'}`, qr.available ? `${qr.version} · 可扫码` : '待生成'))
  card.appendChild(head)

  if (!qr.available) {
    card.appendChild(makeEl('p', 'ops-panel-sub', '尚未生成预览二维码。绑定客户小程序 AppID 与本地上传密钥后（密钥不进入工作区），在对话中说「生成体验版预览」即可在此扫码真机体验。'))
    const checklist = qr.setupChecklist.length > 0 ? qr.setupChecklist : [
      '准备微信小程序 AppID（支持原生 WXML / uni-app / Taro）',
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
  img.src = dlUrl; img.alt = `${qr.filename || '小程序体验版'} 预览二维码`; img.loading = 'lazy'
  frame.appendChild(img)

  const info = makeEl('div', 'mp-ops-qr-info')
  const pills = makeEl('div', 'mp-ops-pill-row')
  if (qr.version) pills.appendChild(makeEl('span', 'ops-meta-pill', `版本 ${qr.version}`))
  if (qr.framework) pills.appendChild(makeEl('span', 'ops-meta-pill', qr.framework))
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

export function renderMiniprogramCanvasContent(data, { getCurrentCtx, planGrid, approvalPanel }) {
  const topGrid = makeEl('div', 'mp-ops-top-grid')
  topGrid.append(renderPreviewQrCard(data, getCurrentCtx), renderServerHealthGrid(data))
  return [renderMiniprogramHeaderBar(data), topGrid, planGrid, approvalPanel, renderDeployReceiptsPanel(data)]
}

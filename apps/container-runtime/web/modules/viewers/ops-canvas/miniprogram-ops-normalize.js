// Normalizes 「小工坊」 Multi-Target DevOps (Web/H5 + Mini-Program + Mini-Game + Server Ops) canvas data.

const FRAMEWORK_LABELS = { native: '原生 WXML', 'uni-app': 'uni-app', uniapp: 'uni-app', taro: 'Taro', game: '微信小游戏' }
const PROJECT_TYPE_LABELS = { miniprogram: '微信小程序', minigame: '微信小游戏' }
const WEB_TARGET_LABELS = { web: '网页 / H5', h5: '网页 / H5', admin: '管理后台', docs: '文档站点', api: '接口文档' }
const WEB_STATUS_META = {
  live: { label: '已上线', cls: 'tone-healthy' }, ready: { label: '可预览', cls: 'tone-healthy' },
  healthy: { label: '可预览', cls: 'tone-healthy' }, online: { label: '已上线', cls: 'tone-healthy' },
  preview: { label: '预览中', cls: 'tone-degraded' }, staging: { label: '预发预览', cls: 'tone-degraded' },
  building: { label: '构建中', cls: 'tone-degraded' }, failed: { label: '异常', cls: 'tone-down' },
  down: { label: '异常', cls: 'tone-down' }, error: { label: '异常', cls: 'tone-down' },
}
const HEALTH_META = {
  healthy: { label: '运行正常', cls: 'tone-healthy' }, ok: { label: '运行正常', cls: 'tone-healthy' },
  degraded: { label: '性能告警', cls: 'tone-degraded' }, warn: { label: '性能告警', cls: 'tone-degraded' },
  down: { label: '服务异常', cls: 'tone-down' }, error: { label: '服务异常', cls: 'tone-down' },
  unknown: { label: '待巡检', cls: 'tone-unknown' },
}
const RECEIPT_KIND_LABELS = {
  upload: '小程序提审上传', mp_upload: '小程序提审上传', minigame_upload: '小游戏提审上传',
  deploy: '服务发布', restart: '服务重启', rollback: '版本回滚', execute: '受控运维执行',
}
const RECEIPT_STATUS_META = {
  succeeded: { label: '执行成功', cls: 'tone-healthy' }, success: { label: '执行成功', cls: 'tone-healthy' },
  ok: { label: '执行成功', cls: 'tone-healthy' }, rolled_back: { label: '已回滚恢复', cls: 'tone-degraded' },
  blocked: { label: '门禁拦截', cls: 'tone-degraded' }, failed: { label: '执行失败', cls: 'tone-down' },
  error: { label: '执行失败', cls: 'tone-down' },
}
const QR_FILE_RE = /(?:preview|qrcode|qr[-_]?code|mp[-_]?preview|miniprogram.*qr|minigame.*qr).*\.(?:png|jpg|jpeg|webp|svg)$/i
const IMG_FILE_RE = /\.(?:png|jpg|jpeg|webp|svg)$/i
const DEFAULT_STUDIO_TITLE = '小工坊 · 应用研发与运维工作台'
const LEGACY_STUDIO_TITLE = '小程序研发与服务器运维工作台'

export function isMiniprogramDevopsMode(definition = {}, artifact = {}) {
  return (
    String(definition?.id || '').trim() === 'miniprogram-devops-v1' ||
    String(definition?.metadata?.recipeFamily || '').trim() === 'miniprogram_devops' ||
    String(artifact?.recipeFamily || '').trim() === 'miniprogram_devops'
  )
}

export function sanitizeSafePreviewUrl(rawUrl) {
  const text = String(rawUrl || '').trim()
  if (!text || /[\u0000-\u001F\u007F\s]/.test(text)) return ''
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return ''
    return parsed.href
  } catch {
    return ''
  }
}

function normalizeProjectType(raw) {
  return String(raw || '').trim().toLowerCase() === 'minigame' ? 'miniGame' : 'miniProgram'
}

function normalizeWebPreviewEntry(raw, idx) {
  if (!raw || typeof raw !== 'object') return null
  const safeUrl = sanitizeSafePreviewUrl(raw.url || raw.previewUrl || raw.href)
  if (!safeUrl) return null
  const rawType = String(raw.targetType || raw.type || 'web').trim().toLowerCase()
  const rawStatus = String(raw.status || 'ready').trim().toLowerCase()
  const stMeta = WEB_STATUS_META[rawStatus] || WEB_STATUS_META.ready
  return {
    label: String(raw.label || raw.name || raw.title || `Web 预览 #${idx + 1}`),
    url: safeUrl,
    targetType: rawType,
    targetLabel: WEB_TARGET_LABELS[rawType] || String(raw.targetType || '网页 / H5'),
    version: String(raw.version || ''),
    status: rawStatus,
    statusLabel: stMeta.label,
    statusCls: stMeta.cls,
    updatedAt: String(raw.updatedAt || raw.generatedAt || ''),
  }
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
  const isMiniGame = String(raw.projectType || '').trim().toLowerCase() === 'minigame'
  const rawKind = String(raw.kind || raw.action || fallbackKind).toLowerCase()
  const kind = isMiniGame && (rawKind === 'upload' || rawKind === 'mp_upload') ? 'minigame_upload' : rawKind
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
  const rawWebInput = artifact.webPreviews ?? artifact.webPreview ?? []
  const rawWebList = Array.isArray(rawWebInput) ? rawWebInput : rawWebInput && typeof rawWebInput === 'object' ? [rawWebInput] : []
  const webPreviews = rawWebList.map(normalizeWebPreviewEntry).filter(Boolean)

  const rawQr = artifact.previewQr || artifact.miniprogramPreview || null
  const qrFile = findQrFile(files, rawQr)
  const projectType = normalizeProjectType(rawQr?.projectType || artifact.projectType)
  const projectTypeLabel = PROJECT_TYPE_LABELS[projectType.toLowerCase()] || '微信小程序'
  const rawFw = String(rawQr?.framework || artifact.framework || '').trim().toLowerCase()
  const previewQr = (rawQr || qrFile) ? {
    available: Boolean(qrFile?.id || rawQr?.fileId),
    fileId: String(qrFile?.id || rawQr?.fileId || ''),
    filename: String(qrFile?.filename || rawQr?.filename || 'mp-preview-qr.png'),
    projectType, projectTypeLabel,
    version: String(rawQr?.version || '体验版'),
    framework: FRAMEWORK_LABELS[rawFw] || String(rawQr?.framework || projectTypeLabel),
    desc: String(rawQr?.desc || rawQr?.summary || '微信扫码即可真机体验最新研发版本'),
    generatedAt: String(rawQr?.generatedAt || rawQr?.updatedAt || qrFile?.updatedAt || ''),
    setupChecklist: Array.isArray(rawQr?.setupChecklist) ? rawQr.setupChecklist.map(String) : [],
  } : { available: false, fileId: '', filename: '', projectType, projectTypeLabel, version: '', framework: FRAMEWORK_LABELS[rawFw] || '原生 / uni-app / Taro / 小游戏', desc: '', generatedAt: '', setupChecklist: [] }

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

  const rawTitle = String(definition?.branding?.title || definition?.name || '').trim()
  const title = !rawTitle || rawTitle === LEGACY_STUDIO_TITLE ? DEFAULT_STUDIO_TITLE : rawTitle
  return {
    title,
    subtitle: String(definition?.branding?.subtitle || '网页 · 小程序 · 小游戏 AI 协同研发 · 多端实时预览 · 审批放行服务器运维'),
    webPreviews, previewQr, serverHealth, receipts,
  }
}

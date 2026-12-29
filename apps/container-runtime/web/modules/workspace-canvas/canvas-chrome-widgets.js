// Canvas chrome widgets: download overflow menu, file update notification banner,
// loading spinner, and error fallback card.

import { createIconSvg } from './canvas-registry-core.js'

const RAW_DOWNLOAD_IDS = new Set([
  'btn-canvas-download',
  'btn-canvas-download-docx',
  'btn-canvas-download-pdf',
])
const RAW_DOWNLOAD_LABELS = new Set(['下载原文件', '下载 Word', '下载 PDF'])

export function collapseDownloadChromeToOverflowMenu(actionsSlot, targetFile, ctx) {
  if (!actionsSlot || !targetFile || targetFile.isVirtualOpsCanvas || targetFile.isVirtualMasterDoc) {
    return null
  }
  actionsSlot.querySelector?.('.canvas-overflow-wrap')?.remove?.()

  const children = Array.from(actionsSlot.childNodes || []).filter((n) => n && n.nodeType === 1)
  const tuckedItems = []
  for (const node of children) {
    if (node.id === 'btn-canvas-export-docx') continue
    const text = String(node.textContent || '').trim()
    const isRawDl =
      RAW_DOWNLOAD_IDS.has(node.id) ||
      (node.tagName === 'A' &&
        (node.getAttribute?.('download') !== null || RAW_DOWNLOAD_LABELS.has(text)) &&
        RAW_DOWNLOAD_LABELS.has(text))
    if (isRawDl) {
      node.remove?.()
      node.className = 'canvas-overflow-item is-download'
      node.setAttribute?.('role', 'menuitem')
      if (node.dataset) node.dataset.inOverflow = 'true'
      tuckedItems.push(node)
    }
  }

  if (tuckedItems.length === 0 && typeof ctx?.getDownloadUrl === 'function') {
    const fallbackDl = document.createElement('a')
    fallbackDl.id = 'btn-canvas-download'
    fallbackDl.className = 'canvas-overflow-item is-download'
    fallbackDl.setAttribute('role', 'menuitem')
    fallbackDl.dataset.inOverflow = 'true'
    fallbackDl.href = ctx.getDownloadUrl(targetFile.id)
    fallbackDl.target = '_blank'
    fallbackDl.rel = 'noopener'
    fallbackDl.setAttribute('download', targetFile.filename || '')
    fallbackDl.textContent = '下载原文件'
    tuckedItems.push(fallbackDl)
  }

  if (tuckedItems.length === 0) return null

  const wrap = document.createElement('div')
  wrap.className = 'canvas-overflow-wrap'

  const triggerBtn = document.createElement('button')
  triggerBtn.type = 'button'
  triggerBtn.id = 'btn-canvas-more'
  triggerBtn.className = 'canvas-overflow-trigger'
  triggerBtn.setAttribute('aria-label', '更多文件操作')
  triggerBtn.setAttribute('aria-haspopup', 'menu')
  triggerBtn.setAttribute('aria-expanded', 'false')
  triggerBtn.title = '更多操作'
  triggerBtn.appendChild(
    createIconSvg('M5 10a1 1 0 1 1 0 .01M10 10a1 1 0 1 1 0 .01M15 10a1 1 0 1 1 0 .01'),
  )

  const menu = document.createElement('div')
  menu.id = 'canvas-overflow-menu'
  menu.className = 'canvas-overflow-menu hidden'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-hidden', 'true')

  const closeMenu = () => {
    menu.classList.add('hidden')
    menu.setAttribute('aria-hidden', 'true')
    triggerBtn.setAttribute('aria-expanded', 'false')
    wrap.classList.remove('is-open')
  }

  for (const item of tuckedItems) {
    item.addEventListener?.('click', () => closeMenu())
    menu.appendChild(item)
  }

  triggerBtn.addEventListener('click', (e) => {
    e?.stopPropagation?.()
    const willOpen = menu.classList.contains('hidden')
    if (willOpen) {
      menu.classList.remove('hidden')
      menu.setAttribute('aria-hidden', 'false')
      triggerBtn.setAttribute('aria-expanded', 'true')
      wrap.classList.add('is-open')
    } else {
      closeMenu()
    }
  })

  const onDocClick = (e) => {
    if (menu.classList.contains('hidden')) return
    const target = e?.target
    if (target && (wrap.contains?.(target) || target === triggerBtn || target === menu)) return
    closeMenu()
  }
  const onDocKeyDown = (e) => {
    if (e?.key === 'Escape' && !menu.classList.contains('hidden')) {
      closeMenu()
    }
  }
  document.addEventListener?.('click', onDocClick)
  document.addEventListener?.('keydown', onDocKeyDown)

  wrap.append(triggerBtn, menu)
  actionsSlot.appendChild(wrap)

  return () => {
    document.removeEventListener?.('click', onDocClick)
    document.removeEventListener?.('keydown', onDocKeyDown)
  }
}

export function renderCanvasLoadingState() {
  const loading = document.createElement('div')
  loading.className = 'canvas-loading-state'
  const spinner = document.createElement('span')
  spinner.className = 'canvas-spinner'
  spinner.setAttribute('aria-hidden', 'true')
  const loadingText = document.createElement('span')
  loadingText.textContent = '正在加载成果画布…'
  loading.append(spinner, loadingText)
  return loading
}

export function renderCanvasErrorCard(err, downloadUrl) {
  const errBox = document.createElement('div')
  errBox.className = 'canvas-fallback-card is-error'
  const h = document.createElement('h3')
  h.className = 'canvas-fallback-title'
  h.textContent = '文档预览加载失败'
  const p = document.createElement('p')
  p.className = 'canvas-fallback-meta'
  p.textContent = err?.message || '请稍后重试，或直接下载原文件查看。'
  const dl = document.createElement('a')
  dl.className = 'btn btn-primary btn-touch'
  dl.href = downloadUrl
  dl.target = '_blank'
  dl.rel = 'noopener'
  dl.textContent = '下载原文件'
  errBox.append(h, p, dl)
  return errBox
}

export function renderFileUpdateBanner({ payload, hasUnsaved, onDiff, onSwitch, onDismiss }) {
  const banner = document.createElement('div')
  banner.id = 'canvas-update-banner'
  banner.className = 'canvas-update-banner'
  banner.setAttribute('role', 'status')

  const msg = document.createElement('span')
  msg.className = 'canvas-update-msg'
  const who = payload.agentLabel || '工作团队'
  const ver = payload.version ? ` ${payload.version}` : ''
  msg.textContent = hasUnsaved
    ? `「${who}」已发布新版本${ver}（您当前的未保存草稿已保留）`
    : `「${who}」已发布新版本${ver}`

  const actions = document.createElement('div')
  actions.className = 'canvas-update-actions'

  const diffBtn = document.createElement('button')
  diffBtn.type = 'button'
  diffBtn.className = 'canvas-update-btn is-diff'
  diffBtn.textContent = '查看红绿改动对比'
  diffBtn.addEventListener('click', () => onDiff?.())

  const switchBtn = document.createElement('button')
  switchBtn.type = 'button'
  switchBtn.className = 'canvas-update-btn is-switch'
  switchBtn.textContent = '切换至新版'
  switchBtn.addEventListener('click', () => onSwitch?.())

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'canvas-update-dismiss'
  closeBtn.setAttribute('aria-label', '关闭提示')
  closeBtn.textContent = '×'
  closeBtn.addEventListener('click', () => onDismiss?.())

  actions.append(diffBtn, switchBtn, closeBtn)
  banner.append(msg, actions)
  return banner
}

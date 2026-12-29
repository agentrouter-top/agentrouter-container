// Deliverable file cards (1-click Canvas review, Diff jump, Word export with pre-export guard, download)
// and collapsible SHA-256 / matrix audit details.

import { buildFileDownloadUrl, buildFileExportUrl } from '../api.js'
import { isArchivedOrSupersededDeliverablePath } from '../../features/v5-shell/latest-bundle-helper.js'
import { formatBytes } from '../state.js'
import {
  getFileExtension,
  isCanvasPreviewableFile,
  showPreExportGuardDialog,
} from '../workspace-canvas.js'
import { resolveDeliverablePlaceholderCount, sanitizeCardCopy } from './helpers.js'

export function renderDeliverableFileCards(
  box,
  { card, project, definition, isLatestBundle, hasPriorVersion, onOpenFileInCanvas },
) {
  if (!card.files?.length) return

  const fileCards = document.createElement('div')
  fileCards.className = 'deliverable-file-cards'

  for (const f of card.files) {
    const cardEl = document.createElement('div')
    const ext = getFileExtension(f.filename)
    const canPreview =
      typeof onOpenFileInCanvas === 'function' &&
      isCanvasPreviewableFile({ filename: f.filename, mimeType: f.mimeType || '' })
    const canExportDocx = ext === '.md' || ext === '.markdown' || ext === '.txt'
    const filePlaceholders = resolveDeliverablePlaceholderCount(card, f)

    cardEl.className = `deliverable-file-card${canPreview ? ' is-previewable' : ''}`

    const fileMeta = {
      fileId: f.fileId,
      filename: f.filename,
      mimeType: f.mimeType,
      bytes: f.bytes,
      area: 'deliverables',
      version: card.version,
      sha256: f.sha256,
    }

    const info = document.createElement('div')
    info.className = 'deliverable-file-info'
    if (canPreview) {
      info.setAttribute('role', 'button')
      info.setAttribute('tabindex', '0')
      info.title = `在线审阅 ${sanitizeCardCopy(f.filename, { definition })}`
      const openHandler = () => onOpenFileInCanvas(fileMeta)
      info.addEventListener('click', openHandler)
      info.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          openHandler()
        }
      })
    }

    const name = document.createElement('div')
    name.className = 'deliverable-file-name'
    const fileTitleSpan = document.createElement('span')
    fileTitleSpan.textContent = sanitizeCardCopy(f.filename, { stripMdExt: true, definition }) || f.filename
    name.appendChild(fileTitleSpan)
    const isFileArchived = isArchivedOrSupersededDeliverablePath(f.path || '', f.filename || '')
    if (isLatestBundle && !isFileArchived) {
      const fileLatestBadge = document.createElement('span')
      fileLatestBadge.className = 'deliverable-latest-pill is-compact'
      fileLatestBadge.textContent = '最新定稿'
      name.appendChild(fileLatestBadge)
    }

    const sub = document.createElement('div')
    sub.className = 'deliverable-file-sub'
    sub.textContent = [
      sanitizeCardCopy(f.role || f.description, { definition }),
      filePlaceholders > 0 ? `${filePlaceholders} 处待完善项` : null,
      formatBytes(f.bytes),
    ]
      .filter(Boolean)
      .join(' · ')
    info.append(name, sub)

    const btns = document.createElement('div')
    btns.className = 'deliverable-file-actions'

    if (canPreview) {
      const previewBtn = document.createElement('button')
      previewBtn.type = 'button'
      previewBtn.className = 'btn btn-primary btn-touch deliverable-review-btn'
      previewBtn.textContent = '在线审阅'
      previewBtn.addEventListener('click', () => onOpenFileInCanvas(fileMeta))
      btns.appendChild(previewBtn)

      if (hasPriorVersion) {
        const diffBtn = document.createElement('button')
        diffBtn.type = 'button'
        diffBtn.className = 'btn btn-secondary btn-touch deliverable-diff-btn'
        diffBtn.textContent = '查看改动对比'
        diffBtn.addEventListener('click', () => onOpenFileInCanvas(fileMeta, { diff: true }))
        btns.appendChild(diffBtn)
      }
    }

    if (canExportDocx) {
      const exportBtn = document.createElement('a')
      exportBtn.className = 'btn btn-secondary btn-touch deliverable-dl-btn'
      exportBtn.href = buildFileExportUrl(project.id, f.fileId, 'docx')
      exportBtn.target = '_blank'
      exportBtn.rel = 'noopener noreferrer'
      exportBtn.setAttribute('download', '')
      exportBtn.textContent = '导出 Word'
      if (filePlaceholders > 0) {
        exportBtn.dataset.placeholderCount = String(filePlaceholders)
        exportBtn.addEventListener('click', (e) => {
          if (typeof document === 'undefined') return
          e.preventDefault()
          showPreExportGuardDialog({
            placeholderCount: filePlaceholders,
            filename: f.filename,
            onConfirm: () => {
              window.open(exportBtn.href, '_blank', 'noopener,noreferrer')
            },
          })
        })
      }
      btns.appendChild(exportBtn)
    }

    const dl = document.createElement('a')
    dl.className = canPreview
      ? 'btn btn-ghost btn-touch deliverable-dl-btn'
      : 'btn btn-secondary btn-touch deliverable-dl-btn'
    dl.href = buildFileDownloadUrl(project.id, f.fileId)
    dl.target = '_blank'
    dl.rel = 'noopener noreferrer'
    dl.textContent = canPreview ? '下载原文件' : '下载查看'
    btns.appendChild(dl)

    cardEl.append(info, btns)
    fileCards.appendChild(cardEl)
  }

  box.appendChild(fileCards)
}

export function renderDeliverableAuditDetails(box, card) {
  if (!card.files?.some((f) => f.sha256) && !card.matrix?.columns?.length) return

  const details = document.createElement('details')
  details.className = 'deliverable-details'
  const summary = document.createElement('summary')
  summary.textContent = card.matrix?.title
    ? `查看「${card.matrix.title}」与文件校验详情`
    : '查看文件校验详情 (SHA-256)'
  details.appendChild(summary)

  if (card.matrix?.columns?.length) {
    const list = document.createElement('div')
    list.className = 'kv-card-list'
    for (const r of card.matrix.rows || []) {
      const rowEl = document.createElement('div')
      rowEl.className = 'kv-card-item'
      for (const col of card.matrix.columns) {
        const line = document.createElement('div')
        line.className = 'small'
        const val = r[col.key]
        line.textContent = `${col.label}：${val === null || val === undefined ? '-' : String(val)}`
        rowEl.appendChild(line)
      }
      list.appendChild(rowEl)
    }
    details.appendChild(list)
  }

  for (const f of card.files || []) {
    if (!f.sha256) continue
    const p = document.createElement('div')
    p.className = 'mono small muted'
    p.style.marginTop = '6px'
    p.style.wordBreak = 'break-all'
    p.textContent = `${f.filename}: ${f.sha256}`
    details.appendChild(p)
  }
  box.appendChild(details)
}

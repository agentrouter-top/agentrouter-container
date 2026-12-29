// Pure-DOM renderer for a staged file selection queue with quota warning and pagination.
// Strictly uses textContent / createElement / DocumentFragment (zero raw HTML injection).

import { DEFAULT_PREVIEW_LIMIT, defaultFormatBytes } from './constants.js'
import { summarizeFileSelection } from './feedback.js'

export function renderUploadFileList(
  listEl,
  {
    files = [],
    maxProjectStorageBytes = 0,
    previewLimit = DEFAULT_PREVIEW_LIMIT,
    expanded = false,
    formatBytes = defaultFormatBytes,
    onRemove = null,
    onClear = null,
    onToggleExpand = null,
    toggleButtonId = 'btn-drop-intake-toggle-list',
    classNames = {},
  } = {},
) {
  if (!listEl) return { expanded: false, summary: summarizeFileSelection([], { maxProjectStorageBytes }) }

  const cls = {
    hidden: 'hidden',
    head: 'drop-intake-list-head',
    clearBtn: 'link-btn',
    quotaWarn: 'drop-intake-quota-warn',
    row: 'drop-intake-file-row',
    info: 'drop-intake-file-info',
    name: 'drop-intake-file-name',
    path: 'drop-intake-file-path',
    size: 'drop-intake-file-size',
    removeBtn: 'drop-intake-file-remove',
    expandBtn: 'drop-intake-expand-btn',
    ...classNames,
  }

  const list = Array.from(files || []).filter(Boolean)
  const summary = summarizeFileSelection(list, { maxProjectStorageBytes })

  listEl.replaceChildren()
  if (list.length === 0) {
    listEl.classList.add(cls.hidden)
    return { expanded: false, summary }
  }

  listEl.classList.remove(cls.hidden)
  const isExpanded = list.length > previewLimit ? Boolean(expanded) : false

  const head = document.createElement('div')
  head.className = cls.head

  const summarySpan = document.createElement('span')
  const folderPart = summary.folderCount > 0 ? `（${summary.folderCount} 个文件夹）` : ''
  const quotaPart =
    summary.maxProjectStorageBytes > 0
      ? ` / ${formatBytes(summary.maxProjectStorageBytes)} 额度`
      : ''
  summarySpan.textContent = `已选 ${summary.count} 份资料${folderPart} · 共 ${formatBytes(summary.totalBytes)}${quotaPart}`

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = cls.clearBtn
  clearBtn.textContent = '清空'
  clearBtn.addEventListener('click', () => {
    onClear?.()
  })
  head.append(summarySpan, clearBtn)
  listEl.appendChild(head)

  if (summary.overProjectQuota) {
    const warnEl = document.createElement('div')
    warnEl.className = cls.quotaWarn
    warnEl.textContent = `当前已选资料总大小（${formatBytes(summary.totalBytes)}）超过单项目 ${formatBytes(summary.maxProjectStorageBytes)} 额度，请移除部分大文件后再提交`
    listEl.appendChild(warnEl)
  }

  const visibleCount = isExpanded ? list.length : Math.min(list.length, previewLimit)
  const frag =
    typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null
  const rowTarget = frag || listEl

  for (let idx = 0; idx < visibleCount; idx += 1) {
    const f = list[idx]
    const displayName = String(f.uploadName || f.name || '未命名文件')
    const displayPath = String(f.displayPath || f.relativePath || '')
    const folderPrefix = displayPath.includes('/')
      ? displayPath.slice(0, displayPath.lastIndexOf('/'))
      : ''

    const row = document.createElement('div')
    row.className = cls.row

    const info = document.createElement('div')
    info.className = cls.info

    const nameEl = document.createElement('span')
    nameEl.className = cls.name
    nameEl.textContent = displayName
    if (displayPath) nameEl.title = displayPath
    info.appendChild(nameEl)

    if (folderPrefix) {
      const pathEl = document.createElement('span')
      pathEl.className = cls.path
      pathEl.textContent = folderPrefix
      pathEl.title = displayPath
      info.appendChild(pathEl)
    }

    const sizeEl = document.createElement('span')
    sizeEl.className = cls.size
    sizeEl.textContent = formatBytes(f.size)
    info.appendChild(sizeEl)

    const rmBtn = document.createElement('button')
    rmBtn.type = 'button'
    rmBtn.className = cls.removeBtn
    rmBtn.setAttribute('aria-label', `移除 ${displayName}`)
    rmBtn.title = `移除 ${displayName}`
    rmBtn.textContent = '×'
    rmBtn.addEventListener('click', () => {
      onRemove?.(idx, f)
    })

    row.append(info, rmBtn)
    rowTarget.appendChild(row)
  }

  if (frag) {
    listEl.appendChild(frag)
  }

  if (list.length > previewLimit) {
    const remaining = list.length - previewLimit
    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    if (toggleButtonId) toggleBtn.id = toggleButtonId
    toggleBtn.className = cls.expandBtn
    toggleBtn.textContent = isExpanded ? '收起列表' : `展开查看其余 ${remaining} 份`
    toggleBtn.addEventListener('click', () => {
      onToggleExpand?.(!isExpanded)
    })
    listEl.appendChild(toggleBtn)
  }

  return { expanded: isExpanded, summary }
}

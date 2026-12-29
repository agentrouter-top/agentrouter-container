// Empty Workspace Opening (`journey-01-empty-workspace.png`).
// Features the bespoke 4-icon fanning file-cluster SVG motif + 5 hairline format icons +
// soft tactile drop band AND equal zero-file direct start path (`无资料直接开始项目 →`).
// Safe DOM builders only, pure solid porcelain surfaces, zero hardcoded demo strings.

import { renderWorkModeSelectorCards } from '../../modules/work-modes/ui.js'
import {
  clearEl,
  createFileClusterMotifSvg,
  createFormatIconSvg,
  createPenSvg,
  createTraySvg,
  h,
  resolveDoc,
} from './dom-utils.js'

const FORMAT_ITEMS = [
  { kind: 'folder', label: '整个文件夹' },
  { kind: 'pdf', label: 'PDF' },
  { kind: 'word', label: 'Word' },
  { kind: 'excel', label: 'Excel' },
  { kind: 'image', label: '扫描件 / 截图' },
]

export function renderEmptyWorkspaceSheet(
  targetEl,
  {
    doc = null,
    uploading = false,
    onPickFiles = null,
    onPickFolder = null,
    onStartZeroFile = null,
    workModes = [],
    selectedWorkModeId = null,
    onSelectWorkMode = null,
  } = {},
) {
  const d = resolveDoc(doc)
  if (!d || !targetEl) return null
  clearEl(targetEl)

  const formatChildren = []
  FORMAT_ITEMS.forEach((item, idx) => {
    if (idx > 0) {
      formatChildren.push(h('span', { class: 'v5-cold-fmt-dot', 'aria-hidden': 'true', text: '·' }, [], d))
    }
    formatChildren.push(
      h('span', { class: 'v5-cold-fmt' }, [createFormatIconSvg(item.kind, d), h('span', { text: item.label }, [], d)], d),
    )
  })

  const dropBand = h(
    'button',
    {
      id: 'v5-empty-drop-band',
      type: 'button',
      class: 'v5-cold-drop-band',
      on: { click: () => onPickFiles?.() },
    },
    [
      createTraySvg('v5-drop-band-ico', d),
      h('span', { text: uploading ? '正在导入至个人资料空间…' : '拖到此处松手，或点击选取资料' }, [], d),
    ],
    d,
  )

  const folderLink = h(
    'button',
    {
      id: 'v5-empty-pick-folder',
      type: 'button',
      class: 'v5-cold-folder-whisper',
      text: '或选取整个本地文件夹',
      on: { click: () => onPickFolder?.() },
    },
    [],
    d,
  )

  const zeroFileBtn = h(
    'button',
    {
      id: 'v5-btn-zero-file-start',
      type: 'button',
      class: 'v5-cold-link',
      text: '无资料直接开始项目 →',
      on: { click: () => void onStartZeroFile?.() },
    },
    [],
    d,
  )

  const sheet = h(
    'article',
    { id: 'v5-empty-workspace-sheet', class: 'v5-cold-sheet' },
    [
      createFileClusterMotifSvg(d),
      h('h1', { class: 'v5-cold-title', text: '把个人资料一股脑全拖进来' }, [], d),
      h(
        'p',
        {
          class: 'v5-cold-sub',
          text: '不用提前整理、不用分文件夹——直接把文档、表格、扫描件或整个目录拖进来，Agent 会自动消化并跨项目复用。',
        },
        [],
        d,
      ),
      h('div', { class: 'v5-cold-formats', 'aria-label': '支持的常见资料类型' }, formatChildren, d),
      dropBand,
      folderLink,
      h('div', { class: 'v5-cold-or', 'aria-hidden': 'true', text: '或' }, [], d),
      h(
        'div',
        { class: 'v5-cold-alt-row' },
        [
          h(
            'div',
            { class: 'v5-cold-alt-l' },
            [
              createPenSvg('v5-cold-alt-ico', d),
              h('div', null, [
                h('p', { class: 'v5-cold-alt-title', text: '手头暂时没有资料？' }, [], d),
                h('p', { class: 'v5-cold-alt-sub', text: '直接在右侧说出想法，零资料也能立刻立项起草' }, [], d),
              ], d),
            ],
            d,
          ),
          zeroFileBtn,
        ],
        d,
      ),
    ],
    d,
  )

  if (Array.isArray(workModes) && workModes.length > 0) {
    const wmHost = h('div', { id: 'v5-empty-work-mode-host', class: 'v5-empty-work-mode-host' }, [], d)
    renderWorkModeSelectorCards(wmHost, {
      doc: d,
      modes: workModes,
      selectedId: selectedWorkModeId,
      disabled: uploading,
      compact: true,
      onSelect: onSelectWorkMode,
    })
    sheet.appendChild(wmHost)
  }

  const desk = h('div', { class: 'v5-cold-desk' }, [sheet], d)
  targetEl.appendChild(desk)
  return sheet
}

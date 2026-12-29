// Read-Only External Mounts (`外部引用`) Rail Section & Facade (`v5-shell`).
// Mounts files or folders from Personal Space or sibling Projects with ZERO blob duplication.
// Pure DOM builders only: zero unsafe HTML sinks, zero blur filters, zero native blocking dialogs.

import {
  createTreeActionSvg,
  createTreeChevronSvg,
  createTreeFileSvg,
  createTreeFolderSvg,
  h,
} from './dom-utils.js'
export { createExternalRefsModalController, filterExternalRefCatalogItems } from './external-refs-modal.js'

export function formatExternalRefSourceLabel(ref) {
  if (!ref) return '外部引用'
  if (ref.sourceKind === 'personal_space') return '个人空间'
  return ref.sourceProjectTitle || '其他工程'
}

export function renderExternalRefsSection(
  d,
  {
    refs = [],
    query = '',
    activeRefId = null,
    activeRefFileId = null,
    expandedRefIds = new Set(),
    refFolderFilesMap = new Map(),
    onOpenMountModal = null,
    onSelectRef = null,
    onToggleRefFolder = null,
    onSelectRefChildFile = null,
    onContextMenuRef = null,
  } = {},
) {
  const q = String(query || '').trim().toLowerCase()
  const allRefs = Array.isArray(refs) ? refs : []
  const visibleRefs = q
    ? allRefs.filter((r) =>
        `${r.displayName || ''} ${r.sourcePath || ''} ${formatExternalRefSourceLabel(r)}`
          .toLowerCase()
          .includes(q),
      )
    : allRefs

  if (q && visibleRefs.length === 0) return null

  const rows = []
  if (visibleRefs.length === 0) {
    rows.push(
      h(
        'div',
        { class: 'v5-ext-ref-empty', text: '暂无只读引用，点击右上「+ 引用」挂载' },
        [],
        d,
      ),
    )
  } else {
    for (const ref of visibleRefs) {
      const isFolder = ref.targetType === 'folder'
      const isExpanded = isFolder && expandedRefIds.has(ref.id)
      const isStale = Boolean(ref.stale)
      const isSel = activeRefId === ref.id && (!isFolder || !activeRefFileId)
      const srcLabel = formatExternalRefSourceLabel(ref)
      const tipText = isStale
        ? `${ref.displayName} · 源已移除，点击「+ 引用」或右键可一键移除失效引用`
        : `${ref.displayName} · 只读引用自 ${srcLabel}`

      const rowEl = h(
        'div',
        {
          class: `v5-ext-ref-row${isSel ? ' is-selected' : ''}${isStale ? ' is-stale' : ''}`,
          role: 'treeitem',
          dataset: {
            testid: `ext-ref-row-${ref.id}`,
            extRefId: ref.id,
            extRefZone: '1',
            fullTooltip: tipText,
          },
          title: tipText,
          on: {
            click: (e) => {
              e.stopPropagation?.()
              if (isFolder) onToggleRefFolder?.(ref)
              else onSelectRef?.(ref)
            },
            contextmenu: (e) => {
              e.preventDefault?.()
              e.stopPropagation?.()
              onContextMenuRef?.(e.clientX || 120, e.clientY || 120, ref)
            },
          },
        },
        [
          isFolder
            ? h(
                'span',
                { class: `v5-tree-caret${isExpanded ? ' is-open' : ''}`, 'aria-hidden': 'true' },
                [createTreeChevronSvg(d)],
                d,
              )
            : null,
          h('span', { class: 'v5-ext-ref-lock', title: '只读引用（源文件受保护）' }, [
            createTreeActionSvg('lock', 12, d),
          ], d),
          isFolder ? createTreeFolderSvg(isExpanded, d) : createTreeFileSvg(ref.displayName, d),
          h('span', { class: 'v5-tree-fname', text: ref.displayName || '外部引用' }, [], d),
          h('span', { class: 'v5-tree-tail' }, [
            isStale
              ? h('span', { class: 'v5-ext-ref-stale-pill', text: '源已移除' }, [], d)
              : h('span', { class: 'v5-ext-ref-pill', text: `↗ ${srcLabel}` }, [], d),
            h(
              'button',
              {
                type: 'button',
                class: 'v5-tree-row-more-btn',
                'aria-label': `${ref.displayName} 引用选项`,
                dataset: { testid: `more-ref-${ref.id}` },
                on: {
                  click: (e) => {
                    e.stopPropagation?.()
                    const rect = e.currentTarget?.getBoundingClientRect?.() || { right: 260, bottom: 200 }
                    onContextMenuRef?.(rect.right - 180, rect.bottom + 4, ref)
                  },
                },
              },
              [createTreeActionSvg('more', 13, d)],
              d,
            ),
          ], d),
        ],
        d,
      )
      rows.push(rowEl)

      if (isFolder && isExpanded) {
        const children = refFolderFilesMap.get(ref.id)
        const childNodes =
          children === undefined
            ? [h('div', { class: 'v5-ext-ref-empty', text: '正在加载只读目录…' }, [], d)]
            : children.length === 0
              ? [h('div', { class: 'v5-ext-ref-empty', text: isStale ? '源目录已移除' : '目录内暂无文件' }, [], d)]
              : children.map((cf) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'treeitem',
                      class: `v5-tree-item-btn v5-tree-leaf-btn v5-tree-sub-file${activeRefId === ref.id && activeRefFileId === cf.id ? ' is-active' : ''}`,
                      dataset: { extRefZone: '1', extRefChildId: cf.id },
                      title: `${cf.filename || cf.path}（只读引用）`,
                      on: {
                        click: (e) => {
                          e.stopPropagation?.()
                          onSelectRefChildFile?.(ref, cf)
                        },
                      },
                    },
                    [
                      h('span', { class: 'v5-tree-item-l' }, [
                        createTreeFileSvg(cf.filename || cf.path, d),
                        h('span', { class: 'v5-tree-fname', text: cf.filename || cf.path || cf.id }, [], d),
                      ], d),
                    ],
                    d,
                  ),
                )
        rows.push(
          h('div', { class: 'v5-tree-children', role: 'group', dataset: { extRefZone: '1' } }, childNodes, d),
        )
      }
    }
  }

  return h(
    'div',
    {
      class: 'v5-ext-ref-section',
      dataset: { testid: 'ext-ref-section', extRefZone: '1' },
    },
    [
      h('div', { class: 'v5-ext-ref-head' }, [
        h('div', { class: 'v5-ext-ref-title' }, [
          createTreeActionSvg('link-ref', 12, d),
          h('span', { text: '外部引用' }, [], d),
          h('span', { class: 'v5-tree-fnum', dataset: { testid: 'ext-ref-count' }, text: String(allRefs.length) }, [], d),
        ], d),
        h(
          'button',
          {
            type: 'button',
            class: 'v5-ext-ref-add-btn',
            dataset: { testid: 'btn-mount-ref' },
            text: '+ 引用',
            on: {
              click: (e) => {
                e.stopPropagation?.()
                onOpenMountModal?.()
              },
            },
          },
          [],
          d,
        ),
      ], d),
      ...rows,
    ],
    d,
  )
}

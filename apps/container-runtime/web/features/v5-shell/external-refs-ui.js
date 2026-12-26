// Read-Only External Mounts (`外部引用`) Rail Section & Mount Picker Modal (`v5-shell`).
// Mounts files or folders from Personal Space or sibling Projects with ZERO blob duplication.
// Pure DOM builders only: zero raw HTML injection, zero blur filters, zero native blocking dialogs.

import { formatBytes } from '../../modules/state.js'
import {
  clearEl,
  createTreeActionSvg,
  createTreeChevronSvg,
  createTreeFileSvg,
  createTreeFolderSvg,
  h,
  resolveDoc,
} from './dom-utils.js'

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

      const rowEl = h(
        'div',
        {
          class: `v5-ext-ref-row${isSel ? ' is-selected' : ''}${isStale ? ' is-stale' : ''}`,
          role: 'treeitem',
          dataset: {
            testid: `ext-ref-row-${ref.id}`,
            extRefId: ref.id,
            extRefZone: '1',
            fullTooltip: `${ref.displayName} · 只读引用自 ${srcLabel}`,
          },
          title: `${ref.displayName} · 只读引用自 ${srcLabel}`,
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
            title: '从个人空间或其他工程只读挂载资料（零副本复制）',
            on: { click: () => onOpenMountModal?.() },
          },
          [createTreeActionSvg('plus', 10, d), h('span', { text: '引用' }, [], d)],
          d,
        ),
      ], d),
      ...rows,
    ],
    d,
  )
}

export function createExternalRefsModalController({
  doc = null,
  apiClient = null,
  onMounted = null,
  onShowToast = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  let scrimEl = null
  let activeTab = 'personal' // 'personal' | 'project'
  let catalog = null
  let loading = false
  let mountProjectId = null
  let mountedKeySet = new Set()
  let keyBound = false

  function makeMountKey({ sourceKind, sourceProjectId, targetType, sourceFileId, sourceFolderPath }) {
    return `${sourceKind}|${sourceProjectId || ''}|${targetType}|${targetType === 'folder' ? sourceFolderPath || '' : sourceFileId || ''}`
  }

  function handleKeydown(e) {
    if (e?.key === 'Escape' && scrimEl) {
      e.preventDefault?.()
      close()
    }
  }

  function close() {
    if (keyBound) {
      getDoc()?.removeEventListener?.('keydown', handleKeydown)
      keyBound = false
    }
    if (scrimEl) {
      scrimEl.remove?.()
      scrimEl = null
    }
    mountProjectId = null
  }

  function bindEsc() {
    if (keyBound) return
    const d = getDoc()
    if (!d?.addEventListener) return
    keyBound = true
    d.addEventListener('keydown', handleKeydown)
  }

  async function doMount(payload) {
    if (!mountProjectId || !apiClient?.mountProjectExternalRef) return
    try {
      const res = await apiClient.mountProjectExternalRef(mountProjectId, payload)
      mountedKeySet.add(makeMountKey(payload))
      renderMountModal()
      onShowToast?.(`已只读挂载「${payload.displayName || '外部资料'}」`, 'ok', 2800)
      await onMounted?.(res?.ref || null)
    } catch (err) {
      onShowToast?.(err?.message || '挂载外部引用失败', 'warn', 3400)
    }
  }

  function renderMountModal() {
    const d = getDoc()
    if (!d?.body || !mountProjectId) return
    if (!scrimEl || !scrimEl.parentNode) {
      scrimEl = h(
        'div',
        { class: 'v5-modal-scrim', dataset: { testid: 'mount-ref-modal' }, on: { click: close } },
        [],
        d,
      )
      d.body.appendChild(scrimEl)
    }
    clearEl(scrimEl)

    const personalItems = []
    for (const fld of catalog?.personalSpace?.folders || []) {
      personalItems.push({
        sourceKind: 'personal_space',
        sourceProjectId: null,
        targetType: 'folder',
        sourceFolderPath: fld.path,
        displayName: String(fld.path || '').split('/').pop() || fld.path,
        meta: `个人空间 / ${fld.path} · ${fld.fileCount || 0} 份`,
      })
    }
    for (const f of catalog?.personalSpace?.files || []) {
      personalItems.push({
        sourceKind: 'personal_space',
        sourceProjectId: null,
        targetType: 'file',
        sourceFileId: f.id,
        displayName: f.filename || f.path,
        meta: `个人空间 / ${f.path || f.filename}${f.bytes ? ` · ${formatBytes(f.bytes)}` : ''}`,
      })
    }

    const projectItems = []
    for (const proj of catalog?.projects || []) {
      for (const fld of proj.folders || []) {
        projectItems.push({
          sourceKind: 'project',
          sourceProjectId: proj.projectId,
          targetType: 'folder',
          sourceFolderPath: fld.path,
          displayName: String(fld.path || '').split('/').pop() || fld.path,
          meta: `${proj.title || '其他工程'} / ${fld.path} · ${fld.fileCount || 0} 份`,
        })
      }
      for (const f of proj.files || []) {
        projectItems.push({
          sourceKind: 'project',
          sourceProjectId: proj.projectId,
          targetType: 'file',
          sourceFileId: f.id,
          displayName: f.filename || f.path,
          meta: `${proj.title || '其他工程'} / ${f.path || f.filename}${f.bytes ? ` · ${formatBytes(f.bytes)}` : ''}`,
        })
      }
    }

    const activeList = activeTab === 'personal' ? personalItems : projectItems

    const listNodes = loading
      ? [h('div', { class: 'v5-modal-loading', text: '正在加载可引用的资料目录…' }, [], d)]
      : activeList.length === 0
        ? [
            h(
              'div',
              {
                class: 'v5-modal-empty',
                text: activeTab === 'personal' ? '个人空间暂无可挂载的文件或目录' : '其他工程暂无可挂载的文件或目录',
              },
              [],
              d,
            ),
          ]
        : activeList.map((item, idx) => {
            const mKey = makeMountKey(item)
            const isMounted = mountedKeySet.has(mKey)
            return h('div', { class: 'v5-mount-catalog-row', dataset: { testid: `catalog-row-${idx}` } }, [
              h('div', { class: 'v5-mount-catalog-info' }, [
                item.targetType === 'folder' ? createTreeFolderSvg(false, d) : createTreeFileSvg(item.displayName, d),
                h('div', { class: 'v5-mount-catalog-text' }, [
                  h('div', { class: 'v5-mount-catalog-name', text: item.displayName }, [], d),
                  h('div', { class: 'v5-mount-catalog-meta', text: item.meta }, [], d),
                ], d),
              ], d),
              isMounted
                ? h('span', { class: 'v5-mount-done-pill' }, [
                    createTreeActionSvg('check', 11, d),
                    h('span', { text: '已挂载' }, [], d),
                  ], d)
                : h(
                    'button',
                    {
                      type: 'button',
                      class: 'v5-mount-action-btn',
                      dataset: { testid: `mount-btn-${item.sourceFileId || item.sourceFolderPath || idx}` },
                      text: '挂载只读引用',
                      on: { click: () => void doMount(item) },
                    },
                    [],
                    d,
                  ),
            ], d)
          })

    scrimEl.appendChild(
      h(
        'div',
        {
          class: 'v5-modal-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '引用外部资料',
          style: { width: '492px' },
          on: { click: (e) => e.stopPropagation?.() },
        },
        [
          h('div', { class: 'v5-modal-head' }, [
            h('div', { class: 'v5-modal-title' }, [
              createTreeActionSvg('link-ref', 15, d),
              h('span', { text: '引用外部资料（只读挂载 · 零副本）' }, [], d),
            ], d),
            h(
              'button',
              { type: 'button', class: 'v5-modal-close-btn', 'aria-label': '关闭弹窗', on: { click: close } },
              [createTreeActionSvg('x', 14, d)],
              d,
            ),
          ], d),
          h('div', { class: 'v5-modal-body' }, [
            h(
              'div',
              {
                class: 'v5-modal-subhint',
                text: '以只读引用挂载至当前工程「外部引用」，不复制文件、不污染源工程，源文件更新实时同步。',
              },
              [],
              d,
            ),
            h('div', { class: 'v5-mount-tabs' }, [
              h(
                'button',
                {
                  type: 'button',
                  class: `v5-mount-tab${activeTab === 'personal' ? ' is-active' : ''}`,
                  dataset: { testid: 'mount-tab-personal' },
                  text: `个人空间 (${personalItems.length})`,
                  on: {
                    click: () => {
                      activeTab = 'personal'
                      renderMountModal()
                    },
                  },
                },
                [],
                d,
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: `v5-mount-tab${activeTab === 'project' ? ' is-active' : ''}`,
                  dataset: { testid: 'mount-tab-project' },
                  text: `其他工程 (${projectItems.length})`,
                  on: {
                    click: () => {
                      activeTab = 'project'
                      renderMountModal()
                    },
                  },
                },
                [],
                d,
              ),
            ], d),
            h('div', { class: 'v5-mount-catalog-list' }, listNodes, d),
          ], d),
          h('div', { class: 'v5-modal-foot' }, [
            h(
              'button',
              { type: 'button', class: 'v5-btn-secondary', dataset: { testid: 'mount-modal-close' }, text: '完成', on: { click: close } },
              [],
              d,
            ),
          ], d),
        ],
        d,
      ),
    )
  }

  async function openMountModal(projectId, currentRefs = []) {
    if (!projectId) return
    mountProjectId = projectId
    activeTab = 'personal'
    mountedKeySet = new Set((currentRefs || []).map((r) => makeMountKey(r)))
    loading = true
    bindEsc()
    renderMountModal()
    try {
      catalog = (await apiClient?.getProjectExternalRefCatalog?.(projectId)) || {
        personalSpace: { folders: [], files: [] },
        projects: [],
      }
    } catch (err) {
      catalog = { personalSpace: { folders: [], files: [] }, projects: [] }
      onShowToast?.(err?.message || '加载外部资料目录失败', 'warn', 3200)
    } finally {
      loading = false
      renderMountModal()
    }
  }

  function openSourceInfoModal(ref) {
    const d = getDoc()
    if (!d?.body || !ref) return
    close()
    bindEsc()
    const srcLabel = formatExternalRefSourceLabel(ref)
    scrimEl = h(
      'div',
      { class: 'v5-modal-scrim', dataset: { testid: 'source-info-modal' }, on: { click: close } },
      [
        h(
          'div',
          {
            class: 'v5-modal-card',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '只读引用源位置详情',
            style: { width: '440px' },
            on: { click: (e) => e.stopPropagation?.() },
          },
          [
            h('div', { class: 'v5-modal-head' }, [
              h('div', { class: 'v5-modal-title' }, [
                createTreeActionSvg('lock', 15, d),
                h('span', { text: '只读引用源位置详情' }, [], d),
              ], d),
              h(
                'button',
                { type: 'button', class: 'v5-modal-close-btn', 'aria-label': '关闭弹窗', on: { click: close } },
                [createTreeActionSvg('x', 14, d)],
                d,
              ),
            ], d),
            h('div', { class: 'v5-modal-body' }, [
              h('div', { class: 'v5-collision-box is-indigo' }, [
                h('div', { class: 'v5-collision-path', text: ref.displayName || '外部引用' }, [], d),
                h(
                  'div',
                  {
                    class: 'v5-collision-diff is-indigo',
                    text: `源路径：${srcLabel} / ${ref.sourcePath || ref.sourceFolderPath || ref.displayName || ''}`,
                  },
                  [],
                  d,
                ),
              ], d),
              h(
                'div',
                {
                  text: `该资产以只读方式挂载在当前工程中，零副本复制。如需编辑，请前往「${srcLabel}」修改源文件，所有引用工程将自动同步。`,
                },
                [],
                d,
              ),
            ], d),
            h('div', { class: 'v5-modal-foot' }, [
              h('button', { type: 'button', class: 'v5-btn-secondary', text: '知道了', on: { click: close } }, [], d),
            ], d),
          ],
          d,
        ),
      ],
      d,
    )
    d.body.appendChild(scrimEl)
  }

  return {
    openMountModal,
    openSourceInfoModal,
    close,
    isOpen: () => Boolean(scrimEl),
    destroy: close,
  }
}

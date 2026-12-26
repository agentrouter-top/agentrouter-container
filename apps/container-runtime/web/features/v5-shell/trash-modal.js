// Centered Fixed-Geometry 720x500px Porcelain 7-Day "最近删除" Trash Modal (`v5-shell`).
// Supports single/batch Restore, Restore All, and 2-step Permanent Delete / Empty Trash.
// Pure DOM builders only: zero raw HTML injection, zero blur filters, zero native blocking dialogs.

import { state } from '../../modules/state.js'
import {
  clearEl,
  createTreeActionSvg,
  createTreeFileSvg,
  createTreeFolderSvg,
  h,
  resolveDoc,
} from './dom-utils.js'

export function createTrashModalController({
  doc = null,
  apiClient = null,
  onChanged = null,
  onShowToast = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)

  let openProjectId = null
  let scrimEl = null
  let entries = []
  let loading = false
  let busy = false
  let selectedEntryIds = new Set()
  let purgeConfirmId = null
  let emptyConfirm = false
  let batchPurgeConfirm = false
  let keyBound = false

  function handleKeydown(e) {
    if (e?.key === 'Escape' && scrimEl && !busy) {
      e.preventDefault?.()
      close()
    }
  }

  function bindKeys() {
    if (keyBound) return
    const d = getDoc()
    if (!d?.addEventListener) return
    keyBound = true
    d.addEventListener('keydown', handleKeydown)
  }

  function unbindKeys() {
    if (!keyBound) return
    const d = getDoc()
    d?.removeEventListener?.('keydown', handleKeydown)
    keyBound = false
  }

  function close() {
    unbindKeys()
    openProjectId = null
    selectedEntryIds.clear()
    purgeConfirmId = null
    emptyConfirm = false
    batchPurgeConfirm = false
    if (scrimEl) {
      scrimEl.remove?.()
      scrimEl = null
    }
  }

  async function loadEntries() {
    if (!openProjectId || !apiClient?.listProjectTrash) return
    loading = true
    render()
    try {
      const res = await apiClient.listProjectTrash(openProjectId)
      entries = Array.isArray(res?.entries) ? res.entries : []
      const count = Number.isFinite(Number(res?.totalCount)) ? Number(res.totalCount) : entries.length
      state.previewTrashCount = Math.max(0, count)
      const validIds = new Set(entries.map((e) => e.entryId))
      for (const id of [...selectedEntryIds]) {
        if (!validIds.has(id)) selectedEntryIds.delete(id)
      }
    } catch (err) {
      onShowToast?.(err?.message || '加载最近删除失败', 'warn', 3200)
    } finally {
      loading = false
      render()
    }
  }

  async function runRestore(payload, successMsg) {
    if (!openProjectId || busy || !apiClient?.restoreProjectTrash) return
    busy = true
    render()
    try {
      const res = await apiClient.restoreProjectTrash(openProjectId, payload)
      selectedEntryIds.clear()
      purgeConfirmId = null
      emptyConfirm = false
      batchPurgeConfirm = false
      if (Number.isFinite(Number(res?.trashCount))) {
        state.previewTrashCount = Math.max(0, Number(res.trashCount))
      }
      onShowToast?.(successMsg, 'ok', 3200)
      await loadEntries()
      await onChanged?.({ restored: true, result: res })
    } catch (err) {
      const isQuota = err?.status === 413 || err?.code === 'storage_quota_exceeded'
      onShowToast?.(isQuota ? '项目可用存储空间不足，无法还原所选文件，请先清理空间后再试' : (err?.message || '还原失败，请重试'), 'warn', 4200)
    } finally {
      busy = false
      render()
    }
  }

  async function runPurge(payload, successMsg) {
    if (!openProjectId || busy || !apiClient?.purgeProjectTrash) return
    busy = true
    render()
    try {
      const res = await apiClient.purgeProjectTrash(openProjectId, payload)
      selectedEntryIds.clear()
      purgeConfirmId = null
      emptyConfirm = false
      batchPurgeConfirm = false
      if (Number.isFinite(Number(res?.trashCount))) {
        state.previewTrashCount = Math.max(0, Number(res.trashCount))
      }
      onShowToast?.(successMsg, 'ok', 3200)
      await loadEntries()
      await onChanged?.({ purged: true, result: res })
    } catch (err) {
      onShowToast?.(err?.message || '彻底删除失败，请重试', 'warn', 3600)
    } finally {
      busy = false
      render()
    }
  }

  function render() {
    const d = getDoc()
    if (!d?.body || !openProjectId) return

    if (!scrimEl || !scrimEl.parentNode) {
      scrimEl = h(
        'div',
        {
          id: 'v5-trash-modal',
          class: 'v5-modal-scrim',
          dataset: { testid: 'trash-modal' },
          on: { click: close },
        },
        [],
        d,
      )
      d.body.appendChild(scrimEl)
    }
    clearEl(scrimEl)

    const totalCount = entries.length
    const selCount = selectedEntryIds.size
    const allSelected = totalCount > 0 && entries.every((e) => selectedEntryIds.has(e.entryId))

    const headActions = [
      h(
        'button',
        {
          type: 'button',
          class: 'v5-trash-head-btn',
          disabled: busy || totalCount === 0,
          dataset: { testid: 'trash-restore-all-btn' },
          on: { click: () => void runRestore({ restoreAll: true }, `已全部还原 ${totalCount} 项至原属目录`) },
        },
        [createTreeActionSvg('restore', 12, d), h('span', { text: '全部还原' }, [], d)],
        d,
      ),
      emptyConfirm
        ? h(
            'button',
            {
              type: 'button',
              class: 'v5-trash-head-btn is-danger-confirm',
              disabled: busy,
              dataset: { testid: 'trash-empty-confirm-btn' },
              text: `确认清空 (${totalCount})`,
              on: { click: () => void runPurge({ emptyAll: true }, `已清空最近删除（共彻底清理 ${totalCount} 项）`) },
            },
            [],
            d,
          )
        : h(
            'button',
            {
              type: 'button',
              class: 'v5-trash-head-btn is-quiet-danger',
              disabled: busy || totalCount === 0,
              dataset: { testid: 'trash-empty-btn' },
              on: {
                click: () => {
                  emptyConfirm = true
                  purgeConfirmId = null
                  batchPurgeConfirm = false
                  render()
                },
              },
            },
            [createTreeActionSvg('trash', 12, d), h('span', { text: '清空回收站' }, [], d)],
            d,
          ),
      emptyConfirm
        ? h(
            'button',
            {
              type: 'button',
              class: 'v5-btn-secondary',
              text: '取消',
              on: {
                click: () => {
                  emptyConfirm = false
                  render()
                },
              },
            },
            [],
            d,
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          class: 'v5-modal-close-btn',
          'aria-label': '关闭最近删除弹窗',
          dataset: { testid: 'trash-modal-close' },
          on: { click: close },
        },
        [createTreeActionSvg('x', 14, d)],
        d,
      ),
    ]

    let bodyChildren
    if (loading && totalCount === 0) {
      bodyChildren = [h('div', { class: 'v5-trash-modal-empty', text: '正在加载最近删除记录…' }, [], d)]
    } else if (totalCount === 0) {
      bodyChildren = [
        h('div', { class: 'v5-trash-modal-empty', dataset: { testid: 'trash-modal-empty' } }, [
          h('span', { class: 'v5-trash-modal-empty-icon' }, [createTreeActionSvg('trash', 20, d)], d),
          h('div', { class: 'v5-trash-modal-empty-title', text: '回收站为空，删除的文件会在此保留 7 天' }, [], d),
          h(
            'div',
            { class: 'v5-trash-modal-empty-sub', text: '项目内软删除的文件或目录将暂存于此，随时可一键还原至原属目录。' },
            [],
            d,
          ),
        ], d),
      ]
    } else {
      bodyChildren = [
        h('div', { class: 'v5-trash-table-head' }, [
          h(
            'button',
            {
              type: 'button',
              class: `v5-trash-check-btn${allSelected ? ' is-checked' : ''}`,
              'aria-label': allSelected ? '取消全选回收站项目' : '全选回收站项目',
              dataset: { testid: 'trash-select-all' },
              on: {
                click: () => {
                  if (allSelected) selectedEntryIds.clear()
                  else entries.forEach((e) => selectedEntryIds.add(e.entryId))
                  batchPurgeConfirm = false
                  render()
                },
              },
            },
            allSelected ? [createTreeActionSvg('check', 10, d)] : [],
            d,
          ),
          h('span', { text: '文件 / 目录名称' }, [], d),
          h('span', { text: '原属目录' }, [], d),
          h('span', { text: '剩余时间' }, [], d),
          h('span', { class: 'v5-trash-th-right', text: '操作' }, [], d),
        ], d),
        h(
          'div',
          { class: 'v5-trash-table-list', dataset: { testid: 'trash-table-list' } },
          entries.map((entry) => {
            const isFolder = entry.kind === 'folder'
            const isChecked = selectedEntryIds.has(entry.entryId)
            const isConfirming = purgeConfirmId === entry.entryId
            const originLabel = [entry.originalBucketLabel || entry.originalBucket, entry.originalPath]
              .filter(Boolean)
              .join(' / ')

            return h(
              'div',
              {
                class: `v5-trash-table-row${isChecked ? ' is-selected' : ''}`,
                dataset: { testid: `trash-item-${entry.entryId}` },
              },
              [
                h(
                  'button',
                  {
                    type: 'button',
                    class: `v5-trash-check-btn${isChecked ? ' is-checked' : ''}`,
                    'aria-label': `勾选 ${entry.name}`,
                    dataset: { testid: `trash-check-${entry.entryId}` },
                    on: {
                      click: () => {
                        if (selectedEntryIds.has(entry.entryId)) selectedEntryIds.delete(entry.entryId)
                        else selectedEntryIds.add(entry.entryId)
                        batchPurgeConfirm = false
                        render()
                      },
                    },
                  },
                  isChecked ? [createTreeActionSvg('check', 10, d)] : [],
                  d,
                ),
                h('div', { class: 'v5-trash-item-cell' }, [
                  isFolder ? createTreeFolderSvg(false, d) : createTreeFileSvg(entry.name, d),
                  h('span', { class: 'v5-trash-item-name', text: entry.name, title: entry.name }, [], d),
                  isFolder && Number(entry.itemCount) > 0
                    ? h('span', { class: 'v5-trash-item-subtag', text: `含 ${entry.itemCount} 项` }, [], d)
                    : null,
                ], d),
                h('div', { class: 'v5-trash-origin-cell', text: originLabel || '根目录', title: originLabel }, [], d),
                h('div', { class: 'v5-trash-days-cell', text: `剩余 ${Math.max(1, Number(entry.daysLeft || 7))} 天` }, [], d),
                h('div', { class: 'v5-trash-row-actions' }, [
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'v5-trash-restore-btn',
                      disabled: busy,
                      dataset: { testid: `restore-${entry.entryId}` },
                      on: {
                        click: () =>
                          void runRestore({ entryIds: [entry.entryId] }, `已还原「${entry.name}」至原属目录`),
                      },
                    },
                    [createTreeActionSvg('restore', 11, d), h('span', { text: '还原' }, [], d)],
                    d,
                  ),
                  isConfirming
                    ? h(
                        'button',
                        {
                          type: 'button',
                          class: 'v5-trash-purge-confirm',
                          disabled: busy,
                          dataset: { testid: `purge-confirm-${entry.entryId}` },
                          text: '确认删除',
                          on: {
                            click: () =>
                              void runPurge({ entryIds: [entry.entryId] }, `已彻底删除「${entry.name}」并释放空间`),
                          },
                        },
                        [],
                        d,
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          class: 'v5-trash-purge-btn',
                          disabled: busy,
                          dataset: { testid: `purge-${entry.entryId}` },
                          text: '彻底删除',
                          on: {
                            click: () => {
                              purgeConfirmId = entry.entryId
                              emptyConfirm = false
                              render()
                            },
                          },
                        },
                        [],
                        d,
                      ),
                ], d),
              ],
              d,
            )
          }),
          d,
        ),
      ]
    }

    const footLeft =
      selCount > 0
        ? [
            h('span', { class: 'v5-batch-count', text: `已选 ${selCount} 项` }, [], d),
            h(
              'button',
              {
                type: 'button',
                class: 'v5-trash-restore-btn',
                disabled: busy,
                dataset: { testid: 'trash-batch-restore-btn' },
                on: {
                  click: () =>
                    void runRestore(
                      { entryIds: Array.from(selectedEntryIds) },
                      `已批量还原所选 ${selCount} 项`,
                    ),
                },
              },
              [createTreeActionSvg('restore', 11, d), h('span', { text: `还原所选 (${selCount})` }, [], d)],
              d,
            ),
            batchPurgeConfirm
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'v5-trash-purge-confirm',
                    disabled: busy,
                    dataset: { testid: 'trash-batch-purge-confirm-btn' },
                    text: `确认彻底删除 (${selCount})`,
                    on: {
                      click: () =>
                        void runPurge(
                          { entryIds: Array.from(selectedEntryIds) },
                          `已彻底删除所选 ${selCount} 项并释放空间`,
                        ),
                    },
                  },
                  [],
                  d,
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    class: 'v5-trash-purge-btn',
                    disabled: busy,
                    dataset: { testid: 'trash-batch-purge-btn' },
                    text: '彻底删除所选',
                    on: {
                      click: () => {
                        batchPurgeConfirm = true
                        render()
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
                class: 'v5-trash-purge-btn',
                text: '取消选择',
                on: {
                  click: () => {
                    selectedEntryIds.clear()
                    batchPurgeConfirm = false
                    render()
                  },
                },
              },
              [],
              d,
            ),
          ]
        : [
            h(
              'span',
              { text: '零静默永删保护 · 还原将自动恢复至原属目录（原目录不存在时回退至根目录）' },
              [],
              d,
            ),
          ]

    scrimEl.appendChild(
      h(
        'div',
        {
          class: 'v5-trash-modal-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '最近删除',
          dataset: { testid: 'trash-modal-card' },
          on: { click: (e) => e.stopPropagation?.() },
        },
        [
          h('div', { class: 'v5-trash-modal-head' }, [
            h('div', { class: 'v5-trash-modal-title-group' }, [
              h('div', { class: 'v5-trash-modal-title-row' }, [
                createTreeActionSvg('trash', 15, d),
                h('span', { text: '最近删除' }, [], d),
                h('span', { class: 'v5-trash-badge', dataset: { testid: 'trash-modal-count' }, text: String(totalCount) }, [], d),
              ], d),
              h('div', { class: 'v5-trash-modal-sub', text: '删除的项目将保留 7 天，到期自动清理' }, [], d),
            ], d),
            h('div', { class: 'v5-trash-modal-head-actions' }, headActions, d),
          ], d),
          h('div', { class: 'v5-trash-modal-body' }, bodyChildren, d),
          h('div', { class: 'v5-trash-modal-foot' }, [
            h('div', { class: 'v5-trash-modal-foot-left' }, footLeft, d),
            h('button', { type: 'button', class: 'v5-btn-secondary', text: '关闭', on: { click: close } }, [], d),
          ], d),
        ],
        d,
      ),
    )
  }

  async function open(projectId) {
    if (!projectId) return
    openProjectId = projectId
    selectedEntryIds.clear()
    purgeConfirmId = null
    emptyConfirm = false
    batchPurgeConfirm = false
    bindKeys()
    await loadEntries()
  }

  return {
    open,
    close,
    refresh: loadEntries,
    isOpen: () => Boolean(scrimEl && openProjectId),
    destroy: close,
  }
}

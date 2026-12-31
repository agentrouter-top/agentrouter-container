import { getFileVersionDiff } from '../../modules/api-tree-crud.js'
import { h } from '../v5-shell/dom-utils.js'
import { v6Btn } from './icons.js'

export async function renderDrawerComparePaneInto(paneEl, d, {
  projectId, file, canvas, onCloseToRead,
  fetchFileDiff = (pid, fid, { fromVersionId, toVersionId }) =>
    getFileVersionDiff(pid, fid, { from: fromVersionId, to: toVersionId }),
}) {
  const name = file?.filename || file?.path || file?.id || '变更对比'
  const range = h('span', { class: 'v6-compare-range', text: '上一版 → 当前版' }, [], d)
  const head = h('div', { class: 'v6-compare-head' }, [
    h('strong', { text: name, title: name }, [], d), range,
  ], d)
  const list = h('div', { class: 'v6-compare-list' }, [], d)
  paneEl.replaceChildren(head, list)

  function showStatus(text) {
    list.replaceChildren(h('p', { class: 'v6-compare-status', role: 'status', text }, [], d))
    if (projectId && canvas?.openVersions) {
      list.appendChild(v6Btn({
        class: 'v6-drawer-action-btn', text: '查看项目版本历史',
        on: { click: () => { onCloseToRead?.(); void canvas.openVersions(projectId) } },
      }, [], d))
    }
  }

  if (!projectId || !file?.id) {
    showStatus('请选择要对比的项目文件。')
    return
  }

  list.appendChild(h('p', { class: 'v6-compare-status', role: 'status', text: '正在对比版本…' }, [], d))
  let diff
  try {
    diff = await fetchFileDiff(projectId, file.id, { fromVersionId: 'previous', toVersionId: 'current' })
  } catch {
    showStatus('无法加载文件对比，请在项目版本历史中查看。')
    return
  }
  range.textContent = [diff?.fromVersion?.versionLabel, diff?.toVersion?.versionLabel].filter(Boolean).join(' → ')
  if (diff?.status !== 'ready' || !diff.lines?.length) {
    showStatus(diff?.message || '这两个版本没有可显示的文字差异。')
    return
  }

  list.replaceChildren(...diff.lines.map(({ type, text }) => {
    const kind = type === 'add' || type === 'del' ? type : 'ctx'
    const marker = kind === 'add' ? '+' : kind === 'del' ? '−' : ''
    return h('div', { class: `v6-compare-row is-${kind}` }, [
      h('span', { class: 'v6-compare-marker', text: marker }, [], d),
      h('span', { text }, [], d),
    ], d)
  }))
}

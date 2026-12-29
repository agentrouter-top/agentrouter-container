// External Mounts Picker Modal (with instant quick-search & 1-click stale-ref cleanup) + Source Info Modal.
// Pure DOM builders only: zero unsafe HTML sinks, zero blur filters, zero native blocking dialogs.

import { getPreviewProjectId, state } from '../../modules/state.js'
import {
  clearEl, createTreeActionSvg, createTreeFileSvg, createTreeFolderSvg,
  h, resolveDoc, resolveWin,
} from './dom-utils.js'
import {
  buildCatalogLists,
  buildSourceInfoScrim,
  buildWechatQuickStrip,
  filterExternalRefCatalogItems,
  makeMountKey,
  selectActiveWechatBinding,
} from './external-refs-catalog-helpers.js'

const WECHAT_ENDPOINTS_URL = '/api/container/v1/external-endpoints'

export { filterExternalRefCatalogItems }

export function createExternalRefsModalController({
  doc = null, win = null, apiClient = null, fetchImpl = null,
  onMounted = null, onUnmounted = null, onShowToast = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let scrimEl = null, staleHostEl = null, tabsHostEl = null, listHostEl = null, wechatHostEl = null, searchInputEl = null
  let activeTab = 'personal', searchQuery = '', catalog = null, loading = false, removingStale = false
  let mountProjectId = null, mountedKeySet = new Set(), mountingKeySet = new Set(), staleRefs = []
  let keyBound = false, wechatBinding = null, modalOpenGen = 0

  function canUseWechatQuickEntry() {
    const me = state.me
    return typeof me?.wechatBindEligible === 'boolean'
      ? me.wechatBindEligible
      : Boolean(me?.authenticated && !me?.isGuest)
  }

  async function refreshWechatBinding(gen) {
    if (!canUseWechatQuickEntry()) { wechatBinding = null; return }
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl
      : typeof getWin()?.fetch === 'function' ? (...args) => getWin().fetch(...args) : null
    if (!doFetch) return
    try {
      const res = await doFetch(WECHAT_ENDPOINTS_URL, { credentials: 'same-origin', cache: 'no-store' })
      if (!res || !res.ok) return
      const data = await res.json().catch(() => null)
      if (!mountProjectId || gen !== modalOpenGen) return
      const next = selectActiveWechatBinding(data?.endpoints)
      const prevKey = `${wechatBinding?.id || ''}|${wechatBinding?.status || ''}`
      const nextKey = `${next?.id || ''}|${next?.status || ''}`
      wechatBinding = next
      if (prevKey !== nextKey && scrimEl) renderWechatSection()
    } catch { /* quiet fallback */ }
  }

  function openWechatFromMountModal() {
    const pid = mountProjectId
    close()
    const w = getWin()
    if (!w || typeof w.dispatchEvent !== 'function') return
    const detail = { source: 'external_refs_modal', projectId: pid }
    w.dispatchEvent(typeof CustomEvent === 'function'
      ? new CustomEvent('xuzhang:open-wechat-bind-modal', { detail })
      : { type: 'xuzhang:open-wechat-bind-modal', detail })
  }

  function renderWechatSection() {
    const d = getDoc()
    if (!d || !wechatHostEl) return
    clearEl(wechatHostEl)
    if (!canUseWechatQuickEntry()) return
    wechatHostEl.appendChild(buildWechatQuickStrip(d, { wechatBinding, onOpenWechat: openWechatFromMountModal }))
  }

  function handleKeydown(e) {
    if (e?.key === 'Escape' && scrimEl) { e.preventDefault?.(); close() }
  }

  function close() {
    modalOpenGen += 1
    if (keyBound) { getDoc()?.removeEventListener?.('keydown', handleKeydown); keyBound = false }
    if (scrimEl) { scrimEl.remove?.(); scrimEl = null }
    staleHostEl = tabsHostEl = listHostEl = wechatHostEl = searchInputEl = null
    mountProjectId = null
    searchQuery = ''
    removingStale = false
    mountingKeySet.clear()
  }

  function bindEsc() {
    if (keyBound) return
    const d = getDoc()
    if (!d?.addEventListener) return
    keyBound = true
    d.addEventListener('keydown', handleKeydown)
  }

  async function unmountSingleRef(pid, ref) {
    if (typeof onUnmounted === 'function') { await onUnmounted(ref); return }
    if (!pid || !ref?.id || typeof apiClient?.unmountProjectExternalRef !== 'function') {
      throw new Error('暂无法移除失效引用')
    }
    await apiClient.unmountProjectExternalRef(pid, ref.id)
  }

  async function removeAllStaleRefs() {
    if (removingStale || !mountProjectId || staleRefs.length === 0) return
    removingStale = true
    renderStaleSection()
    const remaining = []
    let removedCount = 0
    for (const ref of staleRefs) {
      try {
        await unmountSingleRef(mountProjectId, ref)
        mountedKeySet.delete(makeMountKey(ref))
        removedCount += 1
      } catch {
        remaining.push(ref)
      }
    }
    staleRefs = remaining
    removingStale = false
    if (removedCount > 0) {
      onShowToast?.(`已移除 ${removedCount} 项失效引用`, 'ok', 2800)
      await onMounted?.(null)
    } else {
      onShowToast?.('移除失效引用失败，请稍后重试', 'warn', 3200)
    }
    if (scrimEl) renderMountDynamicSections()
  }

  async function doMount(payload) {
    const mKey = makeMountKey(payload)
    if (!mountProjectId || !apiClient?.mountProjectExternalRef || mountingKeySet.has(mKey)) return
    mountingKeySet.add(mKey)
    renderMountDynamicSections()
    try {
      const res = await apiClient.mountProjectExternalRef(mountProjectId, payload)
      mountedKeySet.add(mKey)
      onShowToast?.(`已只读挂载「${payload.displayName || '外部资料'}」`, 'ok', 2800)
      await onMounted?.(res?.ref || null)
    } catch (err) {
      onShowToast?.(err?.message || '挂载外部引用失败', 'warn', 3400)
    } finally {
      mountingKeySet.delete(mKey)
      if (scrimEl) renderMountDynamicSections()
    }
  }

  function renderStaleSection() {
    const d = getDoc()
    if (!d || !staleHostEl) return
    clearEl(staleHostEl)
    if (staleRefs.length === 0) return
    staleHostEl.appendChild(h('div', {
      class: 'v5-collision-box', dataset: { testid: 'mount-stale-strip' },
      style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
    }, [
      h('div', {}, [
        h('div', { class: 'v5-collision-path', text: `发现 ${staleRefs.length} 项失效引用（源已移除）` }, [], d),
        h('div', { class: 'v5-collision-diff', text: '移除失效引用仅清理列表项，不影响其他文件' }, [], d),
      ], d),
      h('button', {
        type: 'button', class: 'v5-btn-secondary', disabled: removingStale,
        dataset: { testid: 'mount-remove-stale-btn' },
        text: removingStale ? '移除中…' : '移除失效引用',
        on: { click: () => void removeAllStaleRefs() },
      }, [], d),
    ], d))
  }

  function renderMountDynamicSections() {
    const d = getDoc()
    if (!d || !tabsHostEl || !listHostEl) return
    renderStaleSection()
    const { personalItems, projectItems } = buildCatalogLists(catalog)
    const filteredPersonal = filterExternalRefCatalogItems(personalItems, searchQuery)
    const filteredProject = filterExternalRefCatalogItems(projectItems, searchQuery)
    const trimmed = String(searchQuery || '').trim()

    clearEl(tabsHostEl)
    tabsHostEl.appendChild(h('button', {
      type: 'button', class: `v5-mount-tab${activeTab === 'personal' ? ' is-active' : ''}`,
      dataset: { testid: 'mount-tab-personal' },
      text: trimmed ? `个人空间 (${filteredPersonal.length}/${personalItems.length})` : `个人空间 (${personalItems.length})`,
      on: { click: () => { activeTab = 'personal'; renderMountDynamicSections() } },
    }, [], d))
    tabsHostEl.appendChild(h('button', {
      type: 'button', class: `v5-mount-tab${activeTab === 'project' ? ' is-active' : ''}`,
      dataset: { testid: 'mount-tab-project' },
      text: trimmed ? `其他工程 (${filteredProject.length}/${projectItems.length})` : `其他工程 (${projectItems.length})`,
      on: { click: () => { activeTab = 'project'; renderMountDynamicSections() } },
    }, [], d))

    const rawList = activeTab === 'personal' ? personalItems : projectItems
    const activeList = activeTab === 'personal' ? filteredPersonal : filteredProject
    clearEl(listHostEl)
    if (loading) {
      listHostEl.appendChild(h('div', { class: 'v5-modal-loading', text: '正在加载可引用的资料目录…' }, [], d))
      return
    }
    if (rawList.length === 0) {
      listHostEl.appendChild(h('div', {
        class: 'v5-modal-empty',
        text: activeTab === 'personal' ? '个人空间暂无可挂载的文件或目录' : '其他工程暂无可挂载的文件或目录',
      }, [], d))
      return
    }
    if (activeList.length === 0) {
      listHostEl.appendChild(h('div', { class: 'v5-modal-empty', dataset: { testid: 'mount-search-empty' } }, [
        h('div', { text: `未找到匹配「${trimmed}」的可引用资料` }, [], d),
        h('button', {
          type: 'button', class: 'v5-btn-secondary', dataset: { testid: 'mount-search-clear' },
          style: { marginTop: '8px' }, text: '清空搜索',
          on: { click: () => { searchQuery = ''; if (searchInputEl) searchInputEl.value = ''; renderMountDynamicSections() } },
        }, [], d),
      ], d))
      return
    }
    for (let idx = 0; idx < activeList.length; idx += 1) {
      const item = activeList[idx]
      const mKey = makeMountKey(item)
      const isMounted = mountedKeySet.has(mKey)
      const isBusy = mountingKeySet.has(mKey)
      listHostEl.appendChild(h('div', { class: 'v5-mount-catalog-row', dataset: { testid: `catalog-row-${idx}` } }, [
        h('div', { class: 'v5-mount-catalog-info' }, [
          item.targetType === 'folder' ? createTreeFolderSvg(false, d) : createTreeFileSvg(item.displayName, d),
          h('div', { class: 'v5-mount-catalog-text' }, [
            h('div', { class: 'v5-mount-catalog-name', text: item.displayName }, [], d),
            h('div', { class: 'v5-mount-catalog-meta', text: item.meta }, [], d),
          ], d),
        ], d),
        isMounted
          ? h('span', { class: 'v5-mount-done-pill' }, [createTreeActionSvg('check', 11, d), h('span', { text: '已挂载' }, [], d)], d)
          : h('button', {
              type: 'button', class: 'v5-mount-action-btn', disabled: isBusy,
              dataset: { testid: `mount-btn-${item.sourceFileId || item.sourceFolderPath || idx}` },
              text: isBusy ? '挂载中…' : '挂载只读引用',
              on: { click: () => void doMount(item) },
            }, [], d),
      ], d))
    }
  }

  function ensureMountShell() {
    const d = getDoc()
    if (!d?.body || !mountProjectId) return false
    if (scrimEl && scrimEl.parentNode) return true
    staleHostEl = h('div', {}, [], d)
    tabsHostEl = h('div', { class: 'v5-mount-tabs' }, [], d)
    searchInputEl = h('input', {
      id: 'v5-mount-search-input', type: 'search', class: 'v5-modal-input',
      placeholder: '搜索文件名、路径或工程名称…', 'aria-label': '搜索可引用的外部资料',
      dataset: { testid: 'mount-search-input' },
      on: { input: (e) => { searchQuery = String(e?.target?.value ?? ''); renderMountDynamicSections() } },
    }, [], d)
    searchInputEl.value = searchQuery
    listHostEl = h('div', { class: 'v5-mount-catalog-list' }, [], d)
    wechatHostEl = h('div', {}, [], d)

    scrimEl = h('div', { class: 'v5-modal-scrim', dataset: { testid: 'mount-ref-modal' }, on: { click: close } }, [
      h('div', {
        class: 'v5-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '引用外部资料',
        style: { width: '492px' }, on: { click: (e) => e.stopPropagation?.() },
      }, [
        h('div', { class: 'v5-modal-head' }, [
          h('div', { class: 'v5-modal-title' }, [createTreeActionSvg('link-ref', 15, d), h('span', { text: '引用外部资料（只读挂载 · 零副本）' }, [], d)], d),
          h('button', { type: 'button', class: 'v5-modal-close-btn', 'aria-label': '关闭弹窗', on: { click: close } }, [createTreeActionSvg('x', 14, d)], d),
        ], d),
        h('div', { class: 'v5-modal-body' }, [
          h('div', { class: 'v5-modal-subhint', text: '以只读引用挂载至当前工程「外部引用」，不复制文件、不污染源工程，源文件更新实时同步。' }, [], d),
          staleHostEl, tabsHostEl, searchInputEl, listHostEl,
        ], d),
        wechatHostEl,
        h('div', { class: 'v5-modal-foot' }, [
          h('button', { type: 'button', class: 'v5-btn-secondary', dataset: { testid: 'mount-modal-close' }, text: '完成', on: { click: close } }, [], d),
        ], d),
      ], d),
    ], d)
    d.body.appendChild(scrimEl)
    return true
  }

  async function openMountModal(projectId, currentRefs = []) {
    if (!projectId) return
    modalOpenGen += 1
    const gen = modalOpenGen
    mountProjectId = projectId
    activeTab = 'personal'
    searchQuery = ''
    const refList = Array.isArray(currentRefs) ? currentRefs : []
    mountedKeySet = new Set(refList.map((r) => makeMountKey(r)))
    staleRefs = refList.filter((r) => Boolean(r?.stale))
    loading = true
    bindEsc()
    ensureMountShell()
    if (searchInputEl) searchInputEl.value = ''
    renderMountDynamicSections()
    renderWechatSection()
    void refreshWechatBinding(gen)
    try {
      catalog = (await apiClient?.getProjectExternalRefCatalog?.(projectId)) || { personalSpace: { folders: [], files: [] }, projects: [] }
    } catch (err) {
      catalog = { personalSpace: { folders: [], files: [] }, projects: [] }
      onShowToast?.(err?.message || '加载外部资料目录失败', 'warn', 3200)
    } finally {
      if (mountProjectId === projectId && gen === modalOpenGen) { loading = false; renderMountDynamicSections() }
    }
  }

  function openSourceInfoModal(ref) {
    const d = getDoc()
    if (!d?.body || !ref) return
    close()
    bindEsc()
    const pid = ref.projectId || getPreviewProjectId(state) || state.previewProjectId || state.activeProjectId || ''
    scrimEl = buildSourceInfoScrim(d, {
      ref,
      onClose: close,
      onRemoveStale: async () => {
        try {
          await unmountSingleRef(pid, ref)
          onShowToast?.(`已移除失效引用「${ref.displayName || '外部引用'}」`, 'ok', 2800)
          close()
          await onMounted?.(null)
        } catch (err) {
          onShowToast?.(err?.message || '移除失效引用失败', 'warn', 3200)
        }
      },
    })
    d.body.appendChild(scrimEl)
  }

  return { openMountModal, openSourceInfoModal, close, isOpen: () => Boolean(scrimEl), destroy: close }
}

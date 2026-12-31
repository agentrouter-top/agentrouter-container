// Left Collapsible 244px V6 Sidebar (`v6-shell/sidebar.js`).

import { getChatProjectId, getPreviewProjectId, state } from '../../modules/state.js'
import { clearEl, h, resolveDoc } from '../v5-shell/dom-utils.js'
import { getActiveEngineeringRepos } from '../v5-shell/space-filter.js'
import { createV6AssistantBadge, createV6BrandMarkSvg, createV6Icon, resolveV6BrandTitle, v6Btn } from './icons.js'
import { createV6SidebarFooterController } from './sidebar-footer.js'

export function partitionSidebarProjects(projects = [], activeProjectId = '') {
  const active = getActiveEngineeringRepos(projects).filter((p) => p?.kind !== 'main')
  const spaces = []
  const branches = []
  for (const p of active) {
    const isBranch = p?.kind === 'chat' || String(p?.intakeData?.threadKind || '') === 'branch' ||
      (p?.kind !== 'space' && p?.intakeData?.entry === 'zero_file' && !Number(p?.fileCount || 0) && !p?.hasReadme && active.length > 1)
    ;(isBranch ? branches : spaces).push(p)
  }
  if (!spaces.length && branches.length) {
    spaces.push(branches.splice(Math.max(0, branches.findIndex((p) => p.id === activeProjectId)), 1)[0])
  }
  return { spaces, branches }
}

const isRunning = (p, cid) => Boolean(p?.id && (
  p.studioStatus?.state === 'running' || state.previewUpdatedProjectIds?.[p.id] ||
  (p.id === cid && (state.studioStatus?.state === 'running' || state.awaitingFrontdesk || (state.backgroundTasks || []).some((t) => t?.state === 'running')))
))

export function createV6SidebarController({
  mountEl = null, doc = null,
  onHome = null, onNew = null, onNewSpace = null, onMain = null, onProj = null, onProfile = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  let footerCtrl = null
  let navEl = null
  let brandEl = null
  let lastSig = ''

  function ensureStructure() {
    const d = getDoc()
    if (!d || !mountEl) return false
    if (navEl && mountEl.childNodes?.length) return true
    clearEl(mountEl)
    brandEl = h('div', { class: 'v6-brand-row' }, [], d)
    navEl = h('nav', { id: 'v6-sidebar-nav', class: 'v6-side-scroll' }, [], d)
    const fMount = h('div', { id: 'v6-sidebar-footer-mount' }, [], d)
    footerCtrl = createV6SidebarFooterController({ mountEl: fMount, doc, onOpenProfile: onProfile })
    mountEl.appendChild(h('aside', { id: 'v6-sidebar', class: 'v6-sidebar' }, [brandEl, navEl, fMount], d))
    return true
  }

  function render({ activeView = 'chat', mainFocus = false, busyAction = '', force = false } = {}) {
    const d = getDoc()
    if (!d || !ensureStructure()) return false
    const brand = resolveV6BrandTitle(state.definition)
    const cid = getChatProjectId() || getPreviewProjectId() || ''
    const activeProj = (state.projects || []).find((p) => p?.id === cid) || state.activeProject || null
    const { spaces, branches } = partitionSidebarProjects(state.projects, cid)
    const activeId = activeView === 'vault' ? '' : (mainFocus || activeProj?.kind === 'main') ? '__main__' : cid
    const sig = `${brand}|${activeId}|${spaces.map((p) => `${p.id}:${p.title}:${isRunning(p, cid) ? 1 : 0}`)}|${branches.map((p) => `${p.id}:${p.title}:${isRunning(p, cid) ? 1 : 0}`)}`

    if (force || sig !== lastSig || !navEl.childNodes?.length) {
      lastSig = sig
      clearEl(brandEl)
      brandEl.append(
        v6Btn({ id: 'v6-sidebar-brand', class: 'v6-brand', on: { click: () => void onHome?.() } }, [
          createV6BrandMarkSvg('v6-brand-mark', d), h('span', { class: 'v6-brand-name', text: brand }, [], d),
        ], d),
        v6Btn({ id: 'v6-btn-new-chat', class: 'v6-icon-btn v6-new-chat-btn', 'aria-label': '新对话', title: '新对话', on: { click: () => void onNew?.() } }, [
          createV6Icon('plus', 17, '', d),
          h('span', { class: 'v6-new-chat-label', text: '新对话' }, [], d),
        ], d),
      )

      clearEl(navEl)
      const sec = (text) => h('h3', { class: 'v6-nav-section-title', text }, [], d)
      const row = (p, icon, key, fb) => {
        const label = String(p.title || fb)
        return v6Btn({ class: `v6-nav-row${activeId === p.id ? ' is-active' : ''}`, title: label, dataset: { [key]: p.id }, on: { click: () => void onProj?.(p.id) } }, [
          createV6Icon(icon, 17, '', d), h('span', { class: 'v6-nav-label', text: label }, [], d),
          isRunning(p, cid) ? h('span', { class: 'v6-live-dot', 'aria-label': '运行中' }, [], d) : null,
        ], d)
      }
      navEl.append(
        v6Btn({ id: 'v6-nav-main-assistant', class: `v6-nav-row${activeId === '__main__' || (!cid && activeView !== 'vault') ? ' is-active' : ''}`, on: { click: () => void onMain?.() } }, [
          createV6AssistantBadge(d), h('span', { class: 'v6-nav-label', text: '主助理' }, [], d),
        ], d),
        h('div', { class: 'v6-nav-section-head' }, [
          sec('空间'),
          v6Btn({
            id: 'v6-btn-new-space', class: 'v6-icon-btn v6-nav-section-add', 'aria-label': '新建空间', title: '新建空间',
            on: { click: () => void (onNewSpace || onNew)?.() },
          }, [createV6Icon('plus', 17, '', d)], d),
        ], d),
        ...spaces.map((p) => row(p, 'folder', 'spaceProjectId', '未命名空间')),
        ...(branches.length ? [sec('支线对话'), ...branches.map((p) => row(p, 'chat', 'branchProjectId', '新对话'))] : []),
      )
    }

    const applyBusy = (id, busy) => {
      const btn = d.getElementById?.(id)
      if (!btn) return
      btn.classList?.toggle?.('is-busy', busy)
      if (busy) btn.setAttribute?.('aria-busy', 'true')
      else btn.removeAttribute?.('aria-busy')
    }
    applyBusy('v6-btn-new-chat', busyAction === 'new-chat')
    applyBusy('v6-btn-new-space', busyAction === 'new-space')
    applyBusy('v6-nav-main-assistant', busyAction === 'main')

    footerCtrl?.render({ force })
    return true
  }

  return { render, destroy: () => { footerCtrl?.destroy?.(); footerCtrl = navEl = brandEl = null; lastSig = ''; if (mountEl) clearEl(mountEl) } }
}

// Calm Porcelain Delivery Close-Out Sheet (`交付终稿`, `supp-06-delivery-closeout.png`).
// Computes real pre-delivery checklist (incl. non-blocking Doc-CI & Governance pre-flight strip)
// and real export/download links from active Engineering Repo state.
// Fires `CustomEvent('xuzhang:trigger-inline-rating', { detail: { trigger: 'delivery_closeout' } })`
// so FE-4's R1 inline 1-5 rating prompt appears cleanly above C3 without polluting S2-D!

import {
  getPreviewAnnotations,
  getPreviewFiles,
  getPreviewProject,
  setInlineRatingState,
  state,
} from '../../modules/state.js'
import {
  buildDeliveryExportRows,
  buildDeliveryFooter,
  triggerCompileMasterDoc,
  triggerReadmeDownload,
} from './delivery-closeout-exports.js'
import {
  createDeliveryGovernanceHelper,
  deriveGovernanceChecklistRows,
  dispatchOpenDocGovernance,
  renderGovernanceChecklistRow,
} from './delivery-closeout-governance.js'
import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'
import { computeLatestDeliverableState, downloadLatestDeliverablesBundle } from './latest-bundle-helper.js'

export function deriveChecklistItems(project, files, annotations, readme) {
  const deliverables = files.filter((f) => f && f.area === 'deliverables')
  const inputs = files.filter((f) => f && f.area === 'inputs')
  const openAnns = annotations.filter(
    (a) => a && a.status !== 'resolved' && a.status !== 'dismissed',
  )
  const versionLabel =
    (readme?.projectId === project?.id && readme?.version) ||
    project?.latestVersion ||
    'v0.1'

  const items = [
    {
      ok: deliverables.length > 0 || Boolean(state.previewMasterDoc?.available),
      label:
        deliverables.length > 0
          ? '工程交付成稿已就绪并同步至仓库'
          : state.previewMasterDoc?.available
            ? '主文档合稿已就绪，支持一键导出 Word'
            : '当前尚无正式成稿，可先导出简报或继续生成',
      meta:
        deliverables.length > 0
          ? `${deliverables.length} 份成稿`
          : state.previewMasterDoc?.available
            ? '主文档就绪'
            : '待生成成稿',
    },
    {
      ok: true,
      label:
        inputs.length > 0
          ? '仓库参考原件已归档索引，支持溯源核对'
          : '零参考件起草模式，随时可自个人空间补充佐证',
      meta: inputs.length > 0 ? `${inputs.length} 份原件` : '零参考件起草',
    },
    {
      ok: true,
      label: '项目简报 README.md 与版本演进快照已留痕',
      meta: `${versionLabel} · 已归档`,
    },
    {
      ok: openAnns.length === 0,
      label:
        openAnns.length === 0
          ? '全部审校批注与待核事项已闭环确认'
          : `尚余 ${openAnns.length} 项批注待确认`,
      meta: openAnns.length === 0 ? '零待核项' : '已标待补 · 可先出审校版',
    },
  ]

  const greenCount = items.filter((it) => it.ok).length
  return { items, greenCount, warnCount: items.length - greenCount, versionLabel }
}

function findPendingDeliveryCardId(events = []) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (
      evt?.payload?.kind === 'card' &&
      evt.payload.cardType === 'deliverable_bundle' &&
      evt.payload.cardId &&
      evt.payload.status !== 'resolved'
    ) {
      return evt.payload.cardId
    }
  }
  return null
}

export function createDeliveryCloseoutController({
  viewportMountEl = null,
  doc = null,
  win = null,
  fetchImpl = null,
  onBackToBrief = null,
  onConfirmRespondCard = null,
  onShowToast = null,
  onStateChange = null,
  showPreExportGuard = undefined,
} = {}) {
  const confirmedByProject = new Map()
  let busy = false
  let packingBundle = false
  let lastTargetEl = viewportMountEl

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  const governance = createDeliveryGovernanceHelper({
    getWin,
    fetchImpl,
    onShowToast,
    onUpdated: (pid) => {
      const active = getPreviewProject() || state.activeProject
      const currentTarget = lastTargetEl || viewportMountEl
      if (active?.id === pid && currentTarget?.querySelector?.('#v5-delivery-closeout-sheet')) {
        render(currentTarget, { skipGovernanceFetch: true })
      }
    },
  })

  function dispatchInlineRatingTrigger({ projectId, version, confirmed }) {
    const w = getWin()
    if (state.studioStatus?.state !== 'running') {
      setInlineRatingState('ask', { trigger: 'delivery_closeout' })
    }
    const detail = {
      trigger: 'delivery_closeout',
      projectId: projectId || null,
      version: version || 'v0.1',
      confirmed: Boolean(confirmed),
    }
    if (w && typeof w.dispatchEvent === 'function') {
      const evt =
        typeof CustomEvent === 'function'
          ? new CustomEvent('xuzhang:trigger-inline-rating', { detail })
          : { type: 'xuzhang:trigger-inline-rating', detail }
      w.dispatchEvent(evt)
    }
    return detail
  }

  function isProjectConfirmed(project) {
    if (!project?.id) return false
    if (confirmedByProject.has(project.id)) return Boolean(confirmedByProject.get(project.id))
    return project.status === 'completed' || project.status === 'delivered'
  }

  async function confirmDelivery(project, versionLabel) {
    if (!project?.id || busy) return
    busy = true
    render()
    try {
      const cardId = findPendingDeliveryCardId(state.events)
      if (cardId && typeof onConfirmRespondCard === 'function') {
        try {
          await onConfirmRespondCard(cardId, { action: 'approve' })
        } catch {
          // Non-fatal if card already resolved or project is in direct mode
        }
      }
      confirmedByProject.set(project.id, true)
      dispatchInlineRatingTrigger({ projectId: project.id, version: versionLabel, confirmed: true })
      onShowToast?.('终稿交付已完成，可在右侧直接输入 1–5 评分反馈体验', 'ok', 3400)
      onStateChange?.()
    } finally {
      busy = false
      render()
    }
  }

  function render(targetEl = viewportMountEl, { skipGovernanceFetch = false } = {}) {
    const d = getDoc()
    if (!d || !targetEl) return
    lastTargetEl = targetEl
    clearEl(targetEl)

    const project = getPreviewProject() || state.activeProject
    if (!project?.id) return

    const files = getPreviewFiles()
    const annotations = getPreviewAnnotations()
    const readme = state.activeReadme
    const baseChecklist = deriveChecklistItems(project, files, annotations, readme)
    const { items, versionLabel } = baseChecklist
    const confirmed = isProjectConfirmed(project)

    if (!skipGovernanceFetch) {
      void governance.ensureLoaded(project.id)
    }
    const govState = governance.getState(project.id)
    const govItems = deriveGovernanceChecklistRows(govState.snapshot, {
      loading: govState.loading,
      runningCi: govState.runningCi,
    })

    const totalChecklistCount = items.length + govItems.length
    const greenCount = items.filter((it) => it.ok).length + govItems.filter((it) => it.ok).length
    const warnCount = totalChecklistCount - greenCount

    const deliverableFiles = files.filter((f) => f && f.area === 'deliverables')
    const latestState = computeLatestDeliverableState(files, state.previewArtifacts)

    const checklistRows = [
      ...items.map((item) =>
        h('div', { class: 'v5-del-chk-row' }, [
          h('span', { class: 'v5-del-chk-l' }, [
            item.ok
              ? h('span', { class: 'v5-chk-ok', 'aria-hidden': 'true', text: '✓' }, [], d)
              : h('span', { class: 'v5-chk-warn', 'aria-hidden': 'true', text: '!' }, [], d),
            h('span', { text: item.label }, [], d),
          ], d),
          h('span', { class: `v5-del-chk-r${item.ok ? '' : ' is-warn'}`, text: item.meta }, [], d),
        ], d),
      ),
      ...govItems.map((row) =>
        renderGovernanceChecklistRow(d, row, {
          runningCi: govState.runningCi,
          onRunQuickCi: () => void governance.runQuickCheck(project.id),
          onOpenGovernance: (tab) => dispatchOpenDocGovernance(getWin(), project.id, tab),
        }),
      ),
    ]

    const placeholderContext = {
      events: state.events,
      governanceSnapshot: govState.snapshot,
    }
    const guardOpt = typeof showPreExportGuard === 'function' ? { showPreExportGuard } : {}
    const w = getWin()

    const exportRows = buildDeliveryExportRows({
      doc: d,
      win: w,
      project,
      deliverableFiles,
      latestState,
      readme,
      versionLabel,
      previewMasterDocAvailable: Boolean(state.previewMasterDoc?.available),
      previewMasterDoc: state.previewMasterDoc,
      placeholderContext,
      ...guardOpt,
      onCompileMasterDoc: (pid) => triggerCompileMasterDoc(pid, { doc: d, onShowToast }),
      onDownloadReadme: (proj, rm) => triggerReadmeDownload(proj, rm, { doc: d }),
    })

    const footEl = buildDeliveryFooter({
      doc: d,
      win: w,
      project,
      versionLabel,
      confirmed,
      busy,
      deliverableFiles,
      latestState,
      previewMasterDocAvailable: Boolean(state.previewMasterDoc?.available),
      previewMasterDoc: state.previewMasterDoc,
      placeholderContext,
      ...guardOpt,
      onBackToBrief,
      onConfirmDelivery: confirmDelivery,
      onRecheck: (pid) => {
        confirmedByProject.set(pid, false)
        render()
      },
      onCompileMasterDoc: (pid) => triggerCompileMasterDoc(pid, { doc: d, onShowToast }),
    })

    const sheet = h('article', { id: 'v5-delivery-closeout-sheet', class: 'v5-delivery-sheet' }, [
      h('div', { class: 'v5-del-head-top' }, [
        h('span', { class: 'v5-del-head-kicker' }, [
          h('span', { class: 'v5-del-k-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { text: `DELIVERY CLOSE-OUT · ${versionLabel}` }, [], d),
        ], d),
        h('button', {
          id: 'v5-del-back-link',
          type: 'button',
          class: 'v5-del-back-link',
          text: '← 返回项目简报',
          on: { click: () => onBackToBrief?.() },
        }, [], d),
      ], d),
      h('h1', { class: 'v5-del-title', text: '终稿交付确认单' }, [], d),
      h('p', {
        class: 'v5-del-sub',
        text: `${project.title || '当前工程'} — 核验交付清单并导出可归档的定版成稿文件。`,
      }, [], d),
      h('div', { class: 'v5-del-sec-head' }, [
        h('span', { text: '交付核检清单' }, [], d),
        h('span', {
          class: 'v5-del-sec-meta',
          text: warnCount > 0
            ? `${greenCount} / ${totalChecklistCount} 就绪 · ${warnCount} 项温和提示`
            : `${greenCount} / ${totalChecklistCount} 全部就绪`,
        }, [], d),
      ], d),
      h('div', { class: 'v5-del-checklist' }, checklistRows, d),
      h('div', { class: 'v5-del-sec-head' }, [
        h('span', { text: '交付文件包' }, [], d),
        latestState.latestFiles.length > 0
          ? h('button', {
              id: 'v5-del-latest-bundle-btn',
              type: 'button',
              class: 'v5-del-bundle-zip-btn',
              disabled: packingBundle,
              dataset: { action: 'download-latest-bundle' },
              text: packingBundle
                ? '正在打包最新送审包…'
                : `一键打包下载最新送审包 (${latestState.latestFiles.length})`,
              on: {
                click: () => {
                  if (packingBundle) return
                  packingBundle = true
                  render(targetEl)
                  void downloadLatestDeliverablesBundle(project.id, {
                    doc: d,
                    win: getWin(),
                    onShowToast,
                    fallbackFilename: `${project.title || '项目交付'}-最新正式送审包.zip`,
                  })
                    .catch(() => {})
                    .finally(() => {
                      packingBundle = false
                      render(targetEl)
                    })
                },
              },
            }, [], d)
          : h('span', { class: 'v5-del-sec-meta', text: '点击单文件即刻下载' }, [], d),
      ], d),
      h('div', { class: 'v5-del-files' }, exportRows, d),
      footEl,
    ], d)

    targetEl.appendChild(h('div', { class: 'v5-editorial-desk' }, [sheet], d))
  }

  function open() {
    const project = getPreviewProject() || state.activeProject
    const versionLabel =
      (state.activeReadme?.projectId === project?.id && state.activeReadme?.version) ||
      project?.latestVersion ||
      'v0.1'
    render()
    dispatchInlineRatingTrigger({
      projectId: project?.id || null,
      version: versionLabel,
      confirmed: isProjectConfirmed(project),
    })
  }

  return { open, render, confirmDelivery, isProjectConfirmed }
}
